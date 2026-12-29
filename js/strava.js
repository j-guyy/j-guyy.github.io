// js/user-mode.js sets STRAVA_WORKER_URL / STRAVA_ADMIN_PW_KEY in the app's user
// mode (/app/?user=1); everywhere else these are the owner's worker and key.
const WORKER_URL = window.STRAVA_WORKER_URL || 'https://strava-worker.justinguyette.workers.dev';
const GEO_CACHE_KEY = 'strava_geo_cache_v3'; // v3: 0.01° grid precision (was 0.1°)

const GROUPS = {
    'Foot Sports':  ['Run','TrailRun','VirtualRun','Hike','Walk','Snowshoe'],
    'Bike Sports':  ['Ride','GravelRide','EBikeRide','VirtualRide','Handcycle','Velomobile'],
    'Snow Sports':  ['AlpineSki','BackcountrySki','NordicSki','Snowboard','Snowkite'],
    'Water Sports': ['Swim','OpenWaterSwim','Kayaking','Rowing','Surfing','Windsurf','Kitesurf','Canoeing','StandUpPaddling','Sail']
};
const GROUP_ICONS = {
    'Foot Sports':  '🦶',
    'Bike Sports':  '🚴',
    'Snow Sports':  '⛷️',
    'Water Sports': '🏊',
    'Other':        '💪'
};
const GROUP_KEYS = [...Object.keys(GROUPS), 'Other'];

// Friendly display names for Strava sport types
const TYPE_LABELS = {
    TrailRun: 'Trail Run', VirtualRun: 'Virtual Run', EBikeRide: 'E-Bike',
    VirtualRide: 'Virtual Ride', AlpineSki: 'Alpine Ski', BackcountrySki: 'Backcountry Ski',
    NordicSki: 'Nordic Ski', OpenWaterSwim: 'Open Water', StandUpPaddling: 'SUP',
    MountainBikeRide: 'Mountain Bike', GravelRide: 'Gravel Ride',
};
// Anything unlisted is split at its capitals: "WeightTraining" → "Weight Training".
// Escape a stored / remote string before it goes into HTML or an HTML attribute.
function escHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function typeLabel(t) { return TYPE_LABELS[t] || String(t).replace(/([a-z])([A-Z])/g, '$1 $2'); }

// True on /app/ (the Capacitor shell), false on strava.html. Lets shared code
// pick phone-appropriate defaults without forking the module.
function isAppPage() { return document.body.classList.contains('app-page'); }

// ── Filter state ──────────────────────────────────────────────────────────────
// Uses a deactivated set — new types default to active without needing initialization
const deactivatedTypes = new Set();
// Years switched off in the Dashboard's year filter ("2019"), same idea.
const deactivatedYears = new Set();
let currentSlim = [];
// Activities without GPS (treadmill, trainer, pool, weight training): the
// worker keeps them beside `slim` for the app's Weekly Goals (js/goals.js).
let currentIndoor = [];

function activityYear(a) { return a && a.d ? a.d.slice(0, 4) : ''; }

// Whether an activity passes the Dashboard's sport and year filters.
function activityShown(a) {
    return !deactivatedTypes.has(a.t) && !deactivatedYears.has(activityYear(a));
}

function filtersActive() { return deactivatedTypes.size > 0 || deactivatedYears.size > 0; }

// The sport and year filters are remembered between visits (like the metric
// toggle): what's switched off, so a new sport or a new year starts switched on.
const FILTERS_KEY = 'strava_dashboard_filters';
try {
    const saved = JSON.parse(localStorage.getItem(FILTERS_KEY) || 'null');
    if (saved) {
        (saved.types || []).forEach(t => deactivatedTypes.add(t));
        (saved.years || []).forEach(y => deactivatedYears.add(y));
    }
} catch {}

function saveFilters() {
    try {
        localStorage.setItem(FILTERS_KEY, JSON.stringify({ types: [...deactivatedTypes], years: [...deactivatedYears] }));
    } catch {}
}

// Oldest activity first: local date, then start time (`s`, epoch seconds from
// the worker), then Strava id (grows with upload order) for activities stored
// before `s` existed. Sorting by date alone kept same-day activities in the
// stored newest-first order, so a later activity was credited as a first visit.
function byStartTime(a, b) {
    return (a.d || '').localeCompare(b.d || '')
        || ((a.s && b.s) ? a.s - b.s : 0)
        || (Number(a.i) || 0) - (Number(b.i) || 0);
}

// Hunters stamp their saved first visits with this. Bump it to re-pick every
// hunter's first visits after changing byStartTime. Stale data is redone only
// once start times have arrived, so the redo uses them.
const DISCOVERY_ORDER = 1;
function hasStartTimes() { return currentSlim.some(a => a.s); }
function discoveryOrderStale(saved) {
    return (Number(saved?.order) || 0) < DISCOVERY_ORDER && hasStartTimes();
}
function discoveryOrderStamp() { return hasStartTimes() ? DISCOVERY_ORDER : 0; }
let currentTotal = 0;
let currentCache = {};
let lastSyncedAt = null; // most recent sync timestamp, for re-rendering the controls bar
let syncing = false;       // true while a manual force-sync is in flight (drives the button state)
let syncProgress = null;   // { fetched, pct } during a sync, for the progress bar
let lastSyncResult = null; // transient "Synced — N new, M updated" line shown after a sync
let syncFull = false;       // the sync running is a Full sync (every Strava page)
let rebuildOffered = false; // the worker's shrink guard refused the last sync: offer "Rebuild from Strava"
let rebuilding = false;     // true while that rebuild is in flight (with `syncing`)

// ── Admin auth ──────────────────────────────────────────────────────────────
// The Strava admin controls (manual force-sync + the debug-menu resets) are
// gated behind the same password used for travel edits. The password is held in
// localStorage (so it survives Android app restarts, where sessionStorage is
// cleared with the process) and sent as the X-Admin-Password header on
// protected worker calls. The worker is the real gate — it rejects those calls
// without a valid password, so hiding the buttons is just UX.
const ADMIN_PW_KEY = window.STRAVA_ADMIN_PW_KEY || 'strava_admin_pw';
// User mode (/app/?user=1, js/user-mode.js): the person's session token sits
// under ADMIN_PW_KEY so the user worker accepts their saves and syncs. They are
// not the site owner, so the owner's controls (admin login prompt, Log out,
// Debug) are not offered; their Account row on Home has Disconnect.
const IS_USER_MODE = Boolean(window.STRAVA_USER);

function getAdminPw() { return localStorage.getItem(ADMIN_PW_KEY) || ''; }
function isLoggedIn() { return Boolean(getAdminPw()); }
function adminHeaders() {
    const pw = getAdminPw();
    return pw ? { 'X-Admin-Password': pw } : {};
}

// The worker answered 401 to the stored password: it was changed on the
// worker (TRAVEL_PASSWORD) since this device logged in. Forget it, so the
// controls offer the login again instead of failing every sync and save with
// "401". User mode keeps its session token; Home offers Reconnect there.
function passwordRejected(res) {
    if (!res || res.status !== 401 || IS_USER_MODE || !isLoggedIn()) return false;
    localStorage.removeItem(ADMIN_PW_KEY);
    dbg('Admin: the worker no longer accepts the saved password — log in again');
    refreshAdminUI();
    return true;
}

// POST to a protected worker endpoint with the admin password attached.
// Offline (js/offline.js, app only): the page is showing a saved copy of the
// data, so nothing it works out may be saved over newer results on the worker.
function offlineNow() {
    return typeof window.jgOffline === 'function' && window.jgOffline();
}

function adminPost(path, body = null) {
    if (offlineNow()) return Promise.reject(new Error('offline'));
    const opts = { method: 'POST', headers: { ...adminHeaders() } };
    if (body !== null) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
    }
    return fetch(`${WORKER_URL}${path}`, opts).then(res => { passwordRejected(res); return res; });
}

// Every POST …/save route on the worker needs the admin password. A visitor
// who is not logged in still sees the locally computed results; the save is
// skipped (resolves null) with one debug line per visit.
let saveSkipLogged = false;
function savePost(path, body) {
    if (offlineNow()) {
        if (!saveSkipLogged) {
            saveSkipLogged = true;
            dbg('Offline — showing saved data, so results are not saved to the server');
        }
        return Promise.resolve(null);
    }
    if (!isLoggedIn()) {
        if (!saveSkipLogged) {
            saveSkipLogged = true;
            dbg('Not logged in — results are not saved to the server');
        }
        return Promise.resolve(null);
    }
    return adminPost(path, body);
}

async function adminLogin() {
    if (IS_USER_MODE) return; // no owner login in user mode
    const pw = prompt('Enter Strava admin password:');
    if (!pw) return;
    try {
        const res = await fetch(`${WORKER_URL}/auth/check`, {
            method: 'POST',
            headers: { 'X-Admin-Password': pw },
        });
        if (!res.ok) { alert('Incorrect password.'); return; }
        localStorage.setItem(ADMIN_PW_KEY, pw);
        dbg('Admin: logged in');
        refreshAdminUI();
    } catch (err) {
        alert('Login failed: ' + err.message);
    }
}

function adminLogout() {
    if (IS_USER_MODE) return; // would drop the session token; Disconnect is on Home
    localStorage.removeItem(ADMIN_PW_KEY);
    const panel = document.getElementById('debug-panel');
    if (panel) panel.hidden = true;
    dbg('Admin: logged out');
    refreshAdminUI();
}

// Re-render the controls bar to reflect the current login state.
function refreshAdminUI() {
    setCacheInfo(currentSlim.length, currentTotal, lastSyncedAt);
    applyAdminVisibility();
}

// Tell other UI (the app's Home "Sync now" button, js/app.js) that the login
// or sync state changed: a 'stravasync' event on document. Listeners read the
// globals (syncing, syncProgress, lastSyncResult, lastSyncedAt) themselves.
function notifySyncState() {
    document.dispatchEvent(new CustomEvent('stravasync'));
}

// Owner-only controls outside the controls bar (e.g. Mountain Hunter's "Edit
// peaks") carry class="admin-only" and start `hidden` in the HTML, on both
// strava.html and the app shell. Show them only while logged in; logging out
// also leaves peak edit mode so its hide/restore buttons go away with it.
function applyAdminVisibility() {
    const on = isLoggedIn();
    document.querySelectorAll('.admin-only').forEach(el => { el.hidden = !on; });
    try {
        if (!on && mountainEditMode) toggleMountainEditMode();
    } catch { /* Mountain Hunter never initialised (e.g. Leaflet failed to load) */ }
}

// ── Section overview + deep links ─────────────────────────────────────────────
// One entry per feature section on strava.html, keyed by the same names the app
// shell routes on (#county, #tile, …), so strava.html#county deep-links the way
// app/#county does. `panel` is the section's lazy "Show map" body and `open`
// the existing toggle that reveals it; Mountain and Pass keep their tables
// visible without one, so opening them just scrolls. `needsData` sections wait
// for the activity pipeline before their toggle fires (the hunters would
// otherwise initialise against an empty activity list). `blurb` is the
// overview card's caption when /summary has no number for it.
const HUNTER_SECTIONS = [
    { key: 'map',          name: 'Activity Map',    icon: '🗺️', panel: 'map-section',          open: () => toggleMap(),          needsData: true, blurb: 'Every route' },
    { key: 'county',       name: 'County Hunter',   icon: '🇺🇸', panel: 'county-section',       open: () => toggleCountyMap(),    needsData: true },
    { key: 'park',         name: 'Park Hunter',     icon: '🏞️', panel: 'park-section',         open: () => toggleParkMap(),      needsData: true },
    { key: 'metro',        name: 'Metro Hunter',    icon: '🏙️', panel: 'metro-section',        open: () => toggleMetroMap(),     needsData: true },
    { key: 'ecoregion',    name: 'Ecoregion Hunter', icon: '🌿', panel: 'ecoregion-section',   open: () => toggleEcoregionMap(), needsData: true },
    { key: 'tile',         name: 'Tile Hunter',     icon: '🔳', panel: 'tile-section',         open: () => toggleTileMap(),      needsData: true },
    { key: 'city',         name: 'City Hunter',     icon: '🛣️', panel: 'city-section',         open: () => toggleCityMap(),      needsData: true, blurb: 'Street completion' },
    { key: 'mountain',     name: 'Mountain Hunter', icon: '⛰️' },
    { key: 'pass',         name: 'Pass Hunter',     icon: '🚵' },
    { key: 'trail',        name: 'Trail Hunter',    icon: '🥾', panel: 'trail-section',        open: () => toggleTrailMap(),     needsData: true, blurb: 'Trail completion' },
    { key: 'regions',      name: 'Regions',         icon: '🧭', panel: 'regions-body',         open: () => toggleRegions(),      needsData: true, overview: false },
    { key: 'statshunters', name: 'StatsHunters',    icon: '🌍', panel: 'statshunters-section', open: () => toggleStatshunters(true), blurb: 'External map' },
];

let hunterSummary = null;       // last /summary response (null until it lands, or if unavailable)
let pendingSectionOpen = null;  // section key waiting on the activity pipeline

// Headline numbers for every hunter from the worker's /summary. The endpoint
// only exists once the worker is redeployed, so on a 404 fall back to the one
// small read that always worked (the county count); on a network error resolve
// null and callers leave their placeholders alone.
async function fetchHunterSummary() {
    try {
        const res = await fetch(`${WORKER_URL}/summary`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const summary = await res.json();
        if (!summary || !summary.generatedAt) throw new Error('not a summary');
        return summary;
    } catch {
        try {
            const res = await fetch(`${WORKER_URL}/counties/all`);
            if (!res.ok) return null;
            const data = await res.json();
            const n = (data.fips || []).length;
            return n > 0 ? { county: { visited: n } } : null;
        } catch {
            return null;
        }
    }
}

// Short card caption for one section from a /summary response ('' = no number).
// Shared by the strava.html overview and the app's home grid.
function hunterStatText(key, s) {
    if (!s) return '';
    const n = v => Number(v).toLocaleString();
    switch (key) {
        case 'dashboard':
            return s.activities?.total ? `${n(s.activities.total)} activities` : '';
        case 'county':
            return s.county ? `${n(s.county.visited)} counties` : '';
        case 'park':
            return s.park ? `${n(s.park.visited)} federal lands` : '';
        case 'metro':
            return s.metro ? `${n(s.metro.visited)} / ${n(s.metro.total)} metros` : '';
        case 'ecoregion':
            return s.ecoregion ? `${n(s.ecoregion.visited)} / ${n(s.ecoregion.total)} ecoregions` : '';
        case 'tile':
            if (!s.tile) return '';
            return `${n(s.tile.visited)} tiles` + (s.tile.maxSquare > 1 ? ` · ${s.tile.maxSquare}×${s.tile.maxSquare}` : '');
        case 'mountain':
            return s.mountain ? `${n(s.mountain.summited)} peaks` : '';
        case 'pass':
            if (!s.pass) return '';
            return s.pass.total ? `${n(s.pass.climbed)} / ${n(s.pass.total)} passes` : `${n(s.pass.climbed)} passes`;
        case 'city':
        case 'trail': {
            // Saved by the page after it computes coverage (/progress/save);
            // null until then, or while an older worker is deployed.
            const p = s[key];
            if (!p || !Number.isFinite(Number(p.pct))) return '';
            const place = String(p.name || '').split(',')[0].replace(/ National Park$/, '').trim();
            return `${Number(p.pct).toFixed(0)}%` + (place ? ` · ${place}` : '');
        }
        default:
            return '';
    }
}

// strava.html only: a grid of cards near the top, one per section, each with
// its headline stat, that scrolls to and opens that section. The app shell has
// its own home grid and no #strava-overview mount point.
function renderOverview() {
    const el = document.getElementById('strava-overview');
    if (!el || isAppPage()) return;
    el.innerHTML = HUNTER_SECTIONS.filter(h => h.overview !== false).map(h => `
        <a class="overview-card" href="#${h.key}" data-section="${h.key}">
            <span class="overview-card-icon" aria-hidden="true">${h.icon}</span>
            <span class="overview-card-text">
                <span class="overview-card-name">${h.name}</span>
                <span class="overview-card-stat" data-stat="${h.key}"></span>
            </span>
        </a>`).join('');
    el.addEventListener('click', e => {
        const card = e.target.closest('.overview-card');
        if (!card || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        // Keep the URL shareable without firing hashchange (which would open twice).
        history.replaceState(null, '', `#${card.dataset.section}`);
        openHunterSection(card.dataset.section);
    });
    renderOverviewStats();
    fetchHunterSummary().then(summary => {
        hunterSummary = summary;
        renderOverviewStats();
    });
}

function renderOverviewStats() {
    document.querySelectorAll('#strava-overview [data-stat]').forEach(el => {
        const key = el.dataset.stat;
        const h = HUNTER_SECTIONS.find(s => s.key === key);
        let text = key === 'map' && currentSlim.length
            ? `${currentSlim.length.toLocaleString()} with GPS`
            : hunterStatText(key, hunterSummary);
        el.classList.toggle('is-blurb', !text);
        if (!text) text = h?.blurb || '—';
        el.textContent = text;
    });
}

// Scroll to a section and open its lazy body via the existing toggle — only if
// it is still closed, since the toggles flip open/closed.
function openHunterSection(key, { smooth = true, settle = false } = {}) {
    const h = HUNTER_SECTIONS.find(s => s.key === key);
    if (!h) return;
    document.getElementById(h.key)?.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
    if (settle) keepSectionInView(h.key);
    if (!h.panel) return;
    if (h.needsData && currentSlim.length === 0) {
        pendingSectionOpen = key;   // picked up by geocodeAndRender once data lands
        return;
    }
    const panel = document.getElementById(h.panel);
    if (panel && panel.style.display === 'none') h.open();
}

// Sections above a deep-link target (overview stats, Mountain / Pass tables,
// regions) fill in after load and push it down, so keep re-aligning it while
// the page's height changes. Stops on the first sign the user is scrolling or
// tapping, or after a few seconds either way, so it never fights them.
let stopKeepInView = null;
function keepSectionInView(key, maxMs = 6000) {
    if (stopKeepInView) stopKeepInView();
    const target = document.getElementById(key);
    if (!target || typeof ResizeObserver === 'undefined') return;
    const userEvents = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
    const observer = new ResizeObserver(() => target.scrollIntoView({ behavior: 'auto', block: 'start' }));
    const stop = () => {
        observer.disconnect();
        clearTimeout(timer);
        userEvents.forEach(ev => window.removeEventListener(ev, stop));
        if (stopKeepInView === stop) stopKeepInView = null;
    };
    const timer = setTimeout(stop, maxMs);
    userEvents.forEach(ev => window.addEventListener(ev, stop, { passive: true }));
    observer.observe(document.body);
    stopKeepInView = stop;
}

// strava.html#<section> (e.g. #statshunters, where the old standalone page
// redirects) opens that section and scrolls to it. On the app shell these
// hashes are the router's screens, so leave them to app.js.
function openSectionFromHash() {
    if (isAppPage()) return;
    const key = location.hash.replace(/^#/, '');
    if (!HUNTER_SECTIONS.some(h => h.key === key)) return;
    openHunterSection(key, { smooth: false, settle: true });
    // On page load the summary, tables and regions above render later and push
    // the section down, so scroll again once the first render lands (opening
    // is idempotent — an already-open section is only scrolled to).
    if (currentSlim.length === 0) pendingSectionOpen = key;
}

// Countries with regional breakdowns.
// `names` covers variations BigDataCloud may return for the same country.
// `view` is the [lat, lng, zoom] a country's region map opens at before its
// boundaries land; once they do it fits them. `bounds` overrides that fit for
// a country whose polygons wrap the antimeridian — Alaska's Aleutians run past
// 180°E, so the US bounding box would otherwise span the whole globe.
// `country` is the short name on the Regions section's country picker.
// Region polygons live in /data/admin1/<id>.geojson (scripts/build-admin1-regions.py).
const SUBDIVISION_CONFIG = [
    { id: 'us',        names: ['United States', 'United States of America', 'United States of America (the)'], country: 'USA',        flag: '🇺🇸', label: 'US States',           colLabel: 'State',    view: [39, -96, 3],    bounds: [[18, -170], [70, -66]], box: [18.9, -180, 71.5, -66.9] },
    { id: 'canada',    names: ['Canada'],                                    country: 'Canada',     flag: '🇨🇦', label: 'Canadian Provinces',   colLabel: 'Province', view: [58, -96, 3], box: [41.6, -141.1, 83.2, -52.6] },
    { id: 'australia', names: ['Australia'],                                 country: 'Australia',  flag: '🇦🇺', label: 'Australian States',    colLabel: 'State',    view: [-26, 134, 3], box: [-43.7, 112.9, -9.2, 159.2] },
    { id: 'mexico',    names: ['Mexico'],                                    country: 'Mexico',     flag: '🇲🇽', label: 'Mexican States',       colLabel: 'State',    view: [24, -102, 4], box: [14.5, -118.5, 32.8, -86.7] },
    { id: 'china',     names: ['China', 'Hong Kong', 'Macau', 'Macao'],      country: 'China',      flag: '🇨🇳', label: 'Chinese Provinces',    colLabel: 'Province', view: [35, 104, 3], box: [18.1, 73.5, 53.6, 134.9] },
    { id: 'spain',     names: ['Spain'],                                     country: 'Spain',      flag: '🇪🇸', label: 'Spanish Regions',      colLabel: 'Region',   view: [40, -3.5, 5], box: [27.6, -18.2, 43.8, 4.4] },
    { id: 'italy',     names: ['Italy'],                                     country: 'Italy',      flag: '🇮🇹', label: 'Italian Regions',      colLabel: 'Region',   view: [42.5, 12.5, 5], box: [35.4, 6.6, 47.1, 18.6] },
];

// Build a flat lookup: countryName → config entry
const SUBDIVISION_BY_COUNTRY = {};
SUBDIVISION_CONFIG.forEach(cfg => cfg.names.forEach(n => SUBDIVISION_BY_COUNTRY[n] = cfg));

function getGroup(type) {
    for (const [group, types] of Object.entries(GROUPS)) {
        if (types.includes(type)) return group;
    }
    return 'Other';
}

function gridKey(latlng) {
    return `${latlng[0].toFixed(2)},${latlng[1].toFixed(2)}`;
}

// Country name (as Nominatim returns it) → ISO 3166-1 alpha-2 code.
// The flag emoji is derived from the code via regional indicator codepoints.
const COUNTRY_ISO = {
    'United States': 'US', 'United States of America': 'US', 'United States of America (the)': 'US',
    'Canada': 'CA', 'Mexico': 'MX', 'Guatemala': 'GT', 'Costa Rica': 'CR', 'Panama': 'PA',
    'Belize': 'BZ', 'Honduras': 'HN', 'Nicaragua': 'NI', 'El Salvador': 'SV', 'Cuba': 'CU',
    'Dominican Republic': 'DO', 'Haiti': 'HT', 'Jamaica': 'JM', 'Puerto Rico': 'PR',
    'Argentina': 'AR', 'Bolivia': 'BO', 'Brazil': 'BR', 'Chile': 'CL', 'Colombia': 'CO',
    'Ecuador': 'EC', 'Peru': 'PE', 'Uruguay': 'UY', 'Venezuela': 'VE', 'Paraguay': 'PY',
    'United Kingdom': 'GB', 'Ireland': 'IE', 'France': 'FR', 'Germany': 'DE', 'Spain': 'ES',
    'Portugal': 'PT', 'Italy': 'IT', 'Netherlands': 'NL', 'Belgium': 'BE', 'Switzerland': 'CH',
    'Austria': 'AT', 'Greece': 'GR', 'Sweden': 'SE', 'Norway': 'NO', 'Finland': 'FI',
    'Denmark': 'DK', 'Iceland': 'IS', 'Poland': 'PL', 'Czechia': 'CZ', 'Czech Republic': 'CZ',
    'Slovakia': 'SK', 'Hungary': 'HU', 'Romania': 'RO', 'Bulgaria': 'BG', 'Croatia': 'HR',
    'Slovenia': 'SI', 'Serbia': 'RS', 'Bosnia and Herzegovina': 'BA', 'Montenegro': 'ME',
    'Albania': 'AL', 'North Macedonia': 'MK', 'Russia': 'RU', 'Ukraine': 'UA', 'Belarus': 'BY',
    'Estonia': 'EE', 'Latvia': 'LV', 'Lithuania': 'LT', 'Türkiye': 'TR', 'Turkey': 'TR',
    'Luxembourg': 'LU', 'Liechtenstein': 'LI', 'Andorra': 'AD', 'Monaco': 'MC',
    'China': 'CN', 'Japan': 'JP', 'South Korea': 'KR', 'Korea': 'KR', 'North Korea': 'KP',
    'India': 'IN', 'Pakistan': 'PK', 'Nepal': 'NP', 'Bhutan': 'BT', 'Bangladesh': 'BD',
    'Sri Lanka': 'LK', 'Thailand': 'TH', 'Vietnam': 'VN', 'Cambodia': 'KH', 'Laos': 'LA',
    'Malaysia': 'MY', 'Singapore': 'SG', 'Indonesia': 'ID', 'Philippines': 'PH', 'Taiwan': 'TW',
    'Mongolia': 'MN', 'Kazakhstan': 'KZ', 'Kyrgyzstan': 'KG', 'Tajikistan': 'TJ',
    'Uzbekistan': 'UZ', 'Turkmenistan': 'TM', 'Afghanistan': 'AF', 'Iran': 'IR', 'Iraq': 'IQ',
    'Israel': 'IL', 'Jordan': 'JO', 'Lebanon': 'LB', 'Syria': 'SY', 'Saudi Arabia': 'SA',
    'United Arab Emirates': 'AE', 'Oman': 'OM', 'Qatar': 'QA', 'Kuwait': 'KW', 'Bahrain': 'BH',
    'Yemen': 'YE',
    'Australia': 'AU', 'New Zealand': 'NZ', 'Fiji': 'FJ', 'Papua New Guinea': 'PG',
    'Egypt': 'EG', 'Morocco': 'MA', 'Tunisia': 'TN', 'Algeria': 'DZ', 'Libya': 'LY',
    'South Africa': 'ZA', 'Kenya': 'KE', 'Tanzania': 'TZ', 'Ethiopia': 'ET', 'Nigeria': 'NG',
    'Ghana': 'GH', 'Uganda': 'UG', 'Rwanda': 'RW', 'Madagascar': 'MG', 'Namibia': 'NA',
    'Botswana': 'BW', 'Zimbabwe': 'ZW', 'Mozambique': 'MZ', 'Zambia': 'ZM',
};

function countryFlag(name) {
    const code = COUNTRY_ISO[name];
    if (!code) return '';
    return code.replace(/./g, c => String.fromCodePoint(127397 + c.charCodeAt(0)));
}

// Best-effort country lookup for a peak. Tries the peak's own grid cell in
// the geocoding cache first (handles border cases correctly); falls back to
// the country of the activity that summited it (always available since the
// activity is geocoded). Returns the country name or empty string.
function peakCountry(peak, pvs) {
    const peakGeo = currentCache[gridKey([peak.lat, peak.lng])];
    if (peakGeo?.c && peakGeo.c !== 'Unknown') return peakGeo.c;
    for (const v of pvs || []) {
        const act = currentSlim.find(a => a.i === v.actId);
        if (act?.l) {
            const actGeo = currentCache[gridKey(act.l)];
            if (actGeo?.c && actGeo.c !== 'Unknown') return actGeo.c;
        }
    }
    return '';
}

// ── Fetch ─────────────────────────────────────────────────────────────────────

// Load all stored activities from the worker (one fast KV read, no Strava call)
async function loadFromWorker() {
    setStatus('Loading activities…');
    dbg('GET /activities/all — reading from KV…');
    const t0 = Date.now();
    const res = await fetch(`${WORKER_URL}/activities/all`);
    if (!res.ok) throw new Error(`Worker error: ${res.status}`);
    const data = await res.json();
    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    dbg(`Worker responded in ${elapsed}s`, {
        total: data.total,
        slimCount: data.slim?.length ?? 0,
        lastActivityTime: data.lastActivityTime
            ? new Date(data.lastActivityTime * 1000).toLocaleString()
            : null,
    });
    return data;
}

// Tell the worker to fetch all activities from Strava and merge them into KV.
// The worker runs the sync on its own (its SyncRunner), so it carries on if this
// page closes or the app is backgrounded; this page just watches it. The worker
// streams NDJSON: one {type:'progress', fetched} line per page so we can drive a
// real progress bar, {type:'ping'} keep-alives, then a final {type:'done', …}.
// If the stream drops (network blip, app backgrounded, page hidden) we
// reconnect with ?join=1, which re-attaches to the run still going — or, when
// it finished meanwhile, answers {type:'idle', status} with its outcome.
// `join` starts out re-attaching (a page that came back to a running sync).
const SYNC_PENDING_KEY = 'strava_sync_pending'; // set while a sync this browser watched hasn't been seen to finish
const SYNC_STALL_MS = 30000;   // no line for this long → treat the stream as dead and reconnect
const SYNC_RECONNECTS = 6;     // reconnect attempts (only counted while the page is visible)
let syncStreamAbort = null;    // aborts the current sync stream (on returning to the page)

function syncError(message, fatal) {
    return Object.assign(new Error(message), { fatal });
}

async function syncWithWorker({ join = false, full = false } = {}) {
    setStatus('Syncing new activities…');
    dbg(`POST /activities/sync${join ? ' (rejoin)' : ''} — fetching from Strava…`);
    const t0 = Date.now();
    try {
        if (!localStorage.getItem(SYNC_PENDING_KEY)) localStorage.setItem(SYNC_PENDING_KEY, String(Date.now()));
    } catch { /* storage blocked */ }

    // Estimate total pages from the activity count we already have, so the bar
    // advances meaningfully as each 200-activity page lands.
    const estTotal = currentTotal || 0;

    let data = null;
    for (let attempt = 0; ; ) {
        try {
            const outcome = await streamSync(join, estTotal, full);
            data = outcome.type === 'done' ? outcome : await syncResultFromStatus(outcome.status);
            break;
        } catch (err) {
            if (err.fatal) {
                try { localStorage.removeItem(SYNC_PENDING_KEY); } catch { /* ignore */ }
                throw err;
            }
            join = true; // from here on, re-attach rather than start another run
            if (err.resumed) { dbg('Page visible again — reconnecting to the sync'); continue; }
            if (attempt >= SYNC_RECONNECTS) throw err;
            dbg(`Sync connection lost (${err.message}) — reconnecting…`);
            await whenPageVisible();
            await new Promise(r => setTimeout(r, Math.min(16000, 1000 * 2 ** attempt)));
            if (document.visibilityState === 'visible') attempt++;
        }
    }
    try { localStorage.removeItem(SYNC_PENDING_KEY); } catch { /* ignore */ }

    const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
    dbg(`Sync complete in ${elapsed}s`, {
        newActivities: data.newActivities,
        updated: data.updated,
        removed: data.removed,
        total: data.total,
        slimCount: data.slim?.length ?? 0,
        lastActivityTime: data.lastActivityTime
            ? new Date(data.lastActivityTime * 1000).toLocaleString()
            : null,
    });
    lastSyncResult = formatSyncResult(data);
    // Refused by the worker's shrink guard: the way out is a rebuild.
    rebuildOffered = /shrank/.test(data.skipped || '');
    setStatus(lastSyncResult);
    return data;
}

// One connection to the sync stream. Resolves with the 'done' message, or
// {type:'idle', status} when a join finds nothing running. Throws a `fatal`
// error for a failure that reconnecting can't fix (auth, the sync itself
// failing), and a non-fatal one when the connection drops or stalls.
async function streamSync(join, estTotal, full = false) {
    const ctrl = new AbortController();
    syncStreamAbort = ctrl;
    let stallTimer = null;
    const armStall = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => ctrl.abort(syncError('no response from the sync', false)), SYNC_STALL_MS);
    };
    try {
        armStall();
        let res;
        try {
            // light=1: the worker reads only Strava's newest page (the nightly
            // sync does the full refresh) and answers with what changed;
            // full=1 (Full sync) reads every page, still answering with changes.
            res = await fetch(`${WORKER_URL}/activities/sync?light=1${full ? '&full=1' : ''}${join ? '&join=1' : ''}`, {
                method: 'POST', headers: { ...adminHeaders() }, signal: ctrl.signal,
            });
        } catch (err) {
            throw ctrl.signal.aborted && ctrl.signal.reason instanceof Error ? ctrl.signal.reason : err;
        }
        if (passwordRejected(res)) throw syncError('password not accepted — log in again', true);
        if (!res.ok) throw syncError(`Sync error: ${res.status}`, res.status < 500);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let result = null;
        const handleLine = (line) => {
            line = line.trim();
            if (!line) return;
            let msg;
            try { msg = JSON.parse(line); } catch { return; }
            if (msg.type === 'progress') {
                updateSyncProgress(msg.fetched, estTotal);
            } else if (msg.type === 'done' || msg.type === 'idle') {
                result = msg;
            } else if (msg.type === 'error') {
                throw syncError(msg.error || 'sync failed', true);
            }
        };
        while (true) {
            let chunk;
            try {
                chunk = await reader.read();
            } catch (err) {
                throw ctrl.signal.aborted && ctrl.signal.reason instanceof Error ? ctrl.signal.reason : err;
            }
            if (chunk.done) break;
            armStall();
            buf += decoder.decode(chunk.value, { stream: true });
            let nl;
            while ((nl = buf.indexOf('\n')) >= 0) {
                handleLine(buf.slice(0, nl));
                buf = buf.slice(nl + 1);
            }
        }
        if (buf) handleLine(buf); // trailing line without a newline, just in case
        if (!result) throw syncError('sync stream ended early', false);
        return result;
    } finally {
        clearTimeout(stallTimer);
        if (syncStreamAbort === ctrl) syncStreamAbort = null;
    }
}

// A join found no sync running: the run finished (or failed) while this page
// wasn't watching. Report its outcome and fetch the activities it stored.
async function syncResultFromStatus(status) {
    if (status?.state === 'error') throw syncError(status.error || 'sync failed', true);
    if (status?.state !== 'done') throw syncError('sync was interrupted — tap Sync now to run it again', true);
    const tallies = { newActivities: status.newActivities, updated: status.updated, removed: status.removed, skipped: status.skipped };
    if (lastSyncedAt && status.syncedAt && lastSyncedAt >= status.syncedAt) {
        // This page already shows what the run stored.
        return { ...tallies, unchanged: true };
    }
    // KV can lag a few seconds behind the run that just wrote it.
    let fresh = null;
    for (let i = 0; i < 6; i++) {
        fresh = await loadFromWorker();
        if (!status.syncedAt || (fresh.syncedAt || 0) >= status.syncedAt) break;
        await new Promise(r => setTimeout(r, 5000));
    }
    return { ...fresh, ...tallies };
}

function whenPageVisible() {
    if (document.visibilityState === 'visible') return Promise.resolve();
    return new Promise(resolve => {
        const onChange = () => {
            if (document.visibilityState !== 'visible') return;
            document.removeEventListener('visibilitychange', onChange);
            resolve();
        };
        document.addEventListener('visibilitychange', onChange);
    });
}

// Coming back to the page (or the app) while a sync stream is open: the stream
// may have died silently while the page was frozen, so reconnect straight away
// rather than wait for the stall timeout. Rejoining is cheap and idempotent.
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && syncStreamAbort) {
        syncStreamAbort.abort(Object.assign(syncError('page resumed', false), { resumed: true }));
    }
});

// The worker's view of the background sync: { running, state, fetched, … },
// or null when it can't say (logged out, network, a worker without it).
async function fetchSyncStatus() {
    if (!isLoggedIn()) return null;
    try {
        const res = await fetch(`${WORKER_URL}/activities/sync/status`, { headers: { ...adminHeaders() } });
        passwordRejected(res);
        return res.ok ? await res.json() : null;
    } catch {
        return null;
    }
}

// On page load: a sync started earlier (here, in the app, or by the cron) may
// still be running — show its progress bar and follow it. And a sync this
// browser was watching when it left may have finished meanwhile — pick up its
// result. `loaded` is the initial pipeline run.
async function resumeBackgroundSync(loaded) {
    if (!isLoggedIn() || offlineNow()) return;
    let pendingSince = 0;
    try { pendingSince = Number(localStorage.getItem(SYNC_PENDING_KEY)) || 0; } catch { /* ignore */ }
    const status = await fetchSyncStatus();
    if (!status) return;
    if (status.running) {
        dbg(`A sync is already running (${status.fetched || 0} fetched) — following it`);
        runManualSync({ join: true, after: loaded, fetched: status.fetched || 0 });
    } else if (pendingSince) {
        // Only report the worker's last run if it's the one we were watching
        // (allowing for clock skew); otherwise the flag is stale.
        if (status.startedAt && status.startedAt >= pendingSince - 10 * 60 * 1000) {
            runManualSync({ join: true, after: loaded });
        } else {
            try { localStorage.removeItem(SYNC_PENDING_KEY); } catch { /* ignore */ }
        }
    }
}

// Human-readable one-liner for the post-sync summary shown in the controls bar.
function formatSyncResult(r) {
    // The worker kept the stored list (its shrink guard, see syncActivities).
    if (r.skipped) return `Sync failed: ${r.skipped} — kept the stored activities`;
    const parts = [];
    if (r.newActivities) parts.push(`${r.newActivities} new`);
    if (r.updated)       parts.push(`${r.updated} updated`);
    if (r.removed)       parts.push(`${r.removed} removed`);
    return parts.length ? `Synced — ${parts.join(', ')}` : 'Up to date';
}

// Move the progress bar fill directly (no full re-render) as pages arrive.
function updateSyncProgress(fetched, estTotal) {
    const pct = estTotal > 0 ? Math.min(99, Math.round((fetched / estTotal) * 100)) : 0;
    syncProgress = { fetched, pct };
    const fill = document.getElementById('sync-progress-fill');
    if (fill) fill.style.width = `${pct}%`;
    notifySyncState();
}

// ── Geocoding ─────────────────────────────────────────────────────────────────

// A first-level region that is itself a city — China's direct-administered
// municipalities (Beijing, Shanghai, Tianjin, Chongqing) among them — has no
// `state` in Nominatim's address at all: the admin-level-4 boundary is filed
// under `city`, which used to leave every activity there with no subdivision
// at all (no table row, a faint polygon on the region map, and the cell
// re-geocoded on every load because its subdivision never filled in).
// `ISO3166-2-lvl4` is Nominatim's own marker that the address it matched does
// include a first-level region, so when `state` is missing but that code is
// present, the region is one of the city-ish keys.
function cityAsSubdivision(addr) {
    if (!addr['ISO3166-2-lvl4']) return '';
    return addr.city || addr.municipality || addr.county || '';
}

// Regions Nominatim doesn't name usefully, keyed by ISO 3166-2 code (or
// country code). Checked before any address field.
//   • China's municipalities: Nominatim puts the district in `city` (Beijing
//     points come back as "Xicheng District", "Chaoyang District", …), so
//     cityAsSubdivision() would file each district as its own region.
//   • Hong Kong and Macau sit one level above the provinces in OSM (admin
//     level 3), so they have no `state` and only an `ISO3166-2-lvl3` code.
//     The country codes cover Nominatim reporting them as their own countries.
const REGION_BY_ISO = {
    'CN-BJ': 'Beijing', 'CN-SH': 'Shanghai', 'CN-TJ': 'Tianjin', 'CN-CQ': 'Chongqing',
    'CN-HK': 'Hong Kong', 'CN-MO': 'Macau', hk: 'Hong Kong', mo: 'Macau',
};
function isoSubdivision(addr) {
    return REGION_BY_ISO[addr['ISO3166-2-lvl4']] || REGION_BY_ISO[addr['ISO3166-2-lvl3']]
        || REGION_BY_ISO[addr.country_code] || '';
}

// A cached cell needs (re-)geocoding for its subdivision when it has none, or
// when it's a Chinese cell geocoded before isoSubdivision() existed and so
// holds a municipality's district ("Xicheng District") instead of the region.
function needsSubdivision(v) {
    const cfg = SUBDIVISION_BY_COUNTRY[v.c];
    if (!cfg) return false;
    if (!v.s) return true;
    return cfg.id === 'china' && / (District|County)$/.test(v.s);
}

// Single geocoding function using Nominatim — returns both country and subdivision.
// Replaces BigDataCloud which proved unreliable for bulk requests.
async function geocodeKey(lat, lng) {
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            if (attempt > 0) {
                dbg(`Nominatim retry ${attempt} for ${lat},${lng}`);
                await new Promise(r => setTimeout(r, 2000 * attempt));
            }
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 8000);
            const res = await fetch(
                `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&accept-language=en`,
                { headers: { 'User-Agent': 'j-guyy.github.io/strava-stats' }, signal: ctrl.signal }
            );
            clearTimeout(timer);
            if (!res.ok) {
                dbg(`Nominatim HTTP ${res.status} for ${lat},${lng}`);
                continue;
            }
            const data = await res.json();
            const addr = data.address || {};
            const country = addr.country || 'Unknown';
            const rawSubdiv = isoSubdivision(addr) || addr.state || addr.territory || addr.province || cityAsSubdivision(addr);
            return { c: country, s: rawSubdiv ? cleanSubdivision(rawSubdiv) : '' };
        } catch (err) {
            dbg(`Nominatim error for ${lat},${lng} (attempt ${attempt + 1}): ${err.message}`);
        }
    }
    return { c: 'Unknown', s: '' };
}

// Load geo cache — server (KV) is authoritative, localStorage is fallback
async function loadGeoCache() {
    try {
        const res = await fetch(`${WORKER_URL}/geo/all`);
        if (res.ok) {
            const serverCache = await res.json();
            if (Object.keys(serverCache).length > 0) {
                dbg(`Geo cache: ${Object.keys(serverCache).length} entries from server`);
                try { localStorage.setItem(GEO_CACHE_KEY, JSON.stringify(serverCache)); } catch {}
                return serverCache;
            }
        }
    } catch {}

    // Fall back to localStorage (first-ever load, or server cache is empty/reset)
    let cache = {};
    try { cache = JSON.parse(localStorage.getItem(GEO_CACHE_KEY) || '{}'); } catch {}
    dbg(`Geo cache: ${Object.keys(cache).length} entries from localStorage (server was empty)`);
    return cache;
}

async function saveGeoToWorker(cache) {
    try {
        const res = await savePost('/geo/save', cache);
        if (!res) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        dbg(`Geo cache saved to server (${data.keys} entries)`);
    } catch (err) {
        dbg(`Warning: failed to save geo cache to server — ${err.message}`);
    }
}

async function resetGeoCache() {
    if (!confirm('Clear all geocoded location data from the server? This will force a full re-geocode on next load.')) return;
    try {
        await adminPost('/geo/reset');
        localStorage.removeItem(GEO_CACHE_KEY);
        dbg('Geo cache reset on server and locally. Reloading…');
        setTimeout(() => location.reload(), 800);
    } catch (err) {
        dbg(`Reset failed: ${err.message}`);
    }
}

async function resetCountyData() {
    if (!confirm('Clear all county detection data from the server? This will force a full re-detection on next county map open.')) return;
    try {
        await adminPost('/counties/reset');
        countyMapInitialized = false;
        visitedFips.clear();
        countyProcessedIds.clear();
        countyDiscoveries = {};
        dbg('County data reset. Reopen the County Hunter map to re-detect.');
    } catch (err) {
        dbg(`County reset failed: ${err.message}`);
    }
}

let geocodeRunning = false;  // concurrency guard for Nominatim requests

async function geocodeAll(keys, cache) {
    // Single Nominatim pass — handles both country and subdivision in one call.
    // Sequential at 1.1s/cell to respect Nominatim's rate limit.
    // Server-cached after first run so this only ever runs once.
    if (geocodeRunning) {
        dbg('Nominatim geocoding: already running — skipping duplicate');
        return { cache, modified: false };
    }

    const needGeo = keys.filter(k => {
        const v = cache[k];
        if (!v || !v.c || v.c === 'Unknown' || v.b) return true;
        if (needsSubdivision(v)) return true;
        return false;
    });

    if (needGeo.length === 0) return { cache, modified: false };

    geocodeRunning = true;
    const estMins = Math.ceil(needGeo.length * 1.1 / 60);
    dbg(`Nominatim geocoding: ${needGeo.length} cells (~${estMins} min, one-time only)`);

    let succeeded = 0;
    try {
        for (let i = 0; i < needGeo.length; i++) {
            const key = needGeo[i];
            const [lat, lng] = key.split(',').map(Number);
            setStatus(`Geocoding… ${i + 1} / ${needGeo.length}`);

            const result = await geocodeKey(lat, lng);
            if (result.c !== 'Unknown') { cache[key] = result; succeeded++; }

            try { localStorage.setItem(GEO_CACHE_KEY, JSON.stringify(cache)); } catch {}

            // Checkpoint save to server every 25 calls
            if ((i + 1) % 25 === 0) {
                dbg(`Checkpoint ${i + 1} / ${needGeo.length} — ${succeeded} geocoded so far`);
                await saveGeoToWorker(cache);
            }

            if (i < needGeo.length - 1) await new Promise(r => setTimeout(r, 1100));
        }
    } finally {
        geocodeRunning = false;
    }

    dbg(`Geocoding complete: ${succeeded} / ${needGeo.length} cells resolved`);
    try { localStorage.setItem(GEO_CACHE_KEY, JSON.stringify(cache)); } catch {}
    return { cache, modified: succeeded > 0 };
}

// Places cells Nominatim hasn't answered yet with the Regions boundary files
// (/data/admin1/), so a new account's states and provinces show at once
// instead of filling at Nominatim's 1.1 s per cell (newest first, so older
// trips came last). Only files whose box holds a pending cell are fetched; a
// cell no polygon holds (another country, a simplified coast) is left to
// Nominatim. A placed cell is marked `b` and is still geocoded later, which
// replaces it: simplified borders misplace a few cells that sit on a border.
// Returns how many cells it placed.
function cellInBox(lat, lng, [minLat, minLng, maxLat, maxLng]) {
    return lat >= minLat && lat <= maxLat && lng >= minLng && lng <= maxLng;
}

// pointInFeature, but a point in a hole (the Vatican in Lazio, San Marino in
// Emilia-Romagna) is outside.
function pointInFeatureWithHoles(lat, lng, feature) {
    const { type, coordinates } = feature.geometry;
    const polys = type === 'Polygon' ? [coordinates] : type === 'MultiPolygon' ? coordinates : [];
    return polys.some(([outer, ...holes]) =>
        pointInRing(lat, lng, outer) && !holes.some(h => pointInRing(lat, lng, h)));
}

const cellPoint = k => { const [lat, lng] = k.split(',').map(Number); return { k, lat, lng }; };

async function placeCellsByBoundary(keys, cache) {
    let pending = keys.filter(k => {
        const v = cache[k];
        return !v || !v.c || v.c === 'Unknown' || needsSubdivision(v);
    }).map(cellPoint);
    let placed = 0;
    for (const cfg of SUBDIVISION_CONFIG) {
        if (!pending.length) break;
        const inBox = pending.filter(p => cellInBox(p.lat, p.lng, cfg.box));
        if (!inBox.length) continue;
        let geojson;
        try { geojson = await loadRegionGeoJson(cfg.id); }
        catch (err) { dbg(`Region boundaries (${cfg.id}) failed: ${err.message}`); continue; }
        const locate = p => geojson.features.find(f => pointInFeatureWithHoles(p.lat, p.lng, f));

        // Name each region the way geocoded cells already do (Nominatim says
        // "Tuscany" where the file says "Toscana"), so it stays one table row.
        const nameById = {};
        Object.entries(cache).forEach(([k, v]) => {
            if (!v || v.b || !v.s || !cfg.names.includes(v.c)) return;
            const p = cellPoint(k);
            if (!cellInBox(p.lat, p.lng, cfg.box)) return;
            const f = locate(p);
            if (f && !nameById[f.properties.id]) nameById[f.properties.id] = v.s;
        });

        const done = new Set();
        inBox.forEach(p => {
            const hit = locate(p);
            if (!hit) return;
            cache[p.k] = { c: cfg.names[0], s: nameById[hit.properties.id] || hit.properties.name, b: 1 };
            done.add(p.k);
            placed++;
        });
        pending = pending.filter(p => !done.has(p.k));
        await new Promise(r => setTimeout(r, 0));
    }
    if (placed) {
        dbg(`Region boundaries placed ${placed} cells (${pending.length} left for Nominatim)`);
        try { localStorage.setItem(GEO_CACHE_KEY, JSON.stringify(cache)); } catch {}
    }
    return placed;
}

// Strip common suffixes OSM appends to Chinese province names
function cleanSubdivision(s) {
    return s
        .replace(/ Province$/, '')
        .replace(/ Autonomous Region$/, '')
        .replace(/ Municipality$/, '')
        .replace(/ Special Administrative Region$/, '')
        .trim();
}


// ── Dashboard metric ──────────────────────────────────────────────────────────
// The summary, By Country and Regions tables (and the app's charts,
// js/insights.js) measure by activity count, miles, moving time or climbing.
// Buckets carry all four (`b[col]` = count, `b.sec[col]` = seconds, `b.mi[col]`
// = miles, `b.ft[col]` = feet); metricValue() picks the one being shown.
// Region "visited" logic stays count-based either way.
const METRIC_KEY = 'strava_dashboard_metric';
const DASH_METRICS = {
    count: { label: 'Activities', unit: '' },
    dist:  { label: 'Miles',      unit: 'mi' },
    hours: { label: 'Hours',      unit: 'h' },
    elev:  { label: 'Climbing',   unit: 'ft' },
};
let dashboardMetric = (() => {
    try { const m = localStorage.getItem(METRIC_KEY); return DASH_METRICS[m] ? m : 'count'; } catch { return 'count'; }
})();

function metricValue(bucket, col) {
    switch (dashboardMetric) {
        case 'hours': return (bucket.sec?.[col] || 0) / 3600;
        case 'dist':  return bucket.mi?.[col] || 0;
        case 'elev':  return bucket.ft?.[col] || 0;
        default:      return bucket[col] || 0;
    }
}

// Counts as-is; amounts whole once there's enough to round, one decimal below.
function formatMetric(v) {
    if (dashboardMetric === 'count') return Number(v).toLocaleString();
    if (!v) return '0';
    return v >= 10 ? Math.round(v).toLocaleString() : String(Number(v.toFixed(1)));
}

function setDashboardMetric(metric) {
    if (metric === dashboardMetric) return;
    dashboardMetric = metric;
    try { localStorage.setItem(METRIC_KEY, metric); } catch {}
    renderFilters();
    applyFilters();
}

// ── Build data ────────────────────────────────────────────────────────────────

function newBucket() {
    const b = { total: 0, sec: { total: 0 }, mi: { total: 0 }, ft: { total: 0 } };
    GROUP_KEYS.forEach(g => { b[g] = 0; b.sec[g] = 0; b.mi[g] = 0; b.ft[g] = 0; });
    return b;
}

function addToBucket(b, group, a) {
    const mi = (a.di || 0) / 1609.344;
    const ft = (a.e || 0) * 3.28084;
    b[group]++;
    b.total++;
    b.sec[group] += a.m || 0;
    b.sec.total += a.m || 0;
    b.mi[group] += mi;
    b.mi.total += mi;
    b.ft[group] += ft;
    b.ft.total += ft;
}

// Adds bucket `src` into `dst` (both from newBucket()).
function mergeBucket(dst, src) {
    ['total', ...GROUP_KEYS].forEach(k => {
        dst[k] += src[k] || 0;
        ['sec', 'mi', 'ft'].forEach(f => { dst[f][k] += src[f]?.[k] || 0; });
    });
}

// All 50 US states + DC — pre-populated so states with 0 activities still appear
const US_STATES = [
    'Alabama', 'Alaska', 'Arizona', 'Arkansas', 'California', 'Colorado',
    'Connecticut', 'Delaware', 'District of Columbia', 'Florida', 'Georgia',
    'Hawaii', 'Idaho', 'Illinois', 'Indiana', 'Iowa', 'Kansas', 'Kentucky',
    'Louisiana', 'Maine', 'Maryland', 'Massachusetts', 'Michigan', 'Minnesota',
    'Mississippi', 'Missouri', 'Montana', 'Nebraska', 'Nevada', 'New Hampshire',
    'New Jersey', 'New Mexico', 'New York', 'North Carolina', 'North Dakota',
    'Ohio', 'Oklahoma', 'Oregon', 'Pennsylvania', 'Rhode Island',
    'South Carolina', 'South Dakota', 'Tennessee', 'Texas', 'Utah', 'Vermont',
    'Virginia', 'Washington', 'West Virginia', 'Wisconsin', 'Wyoming',
];

// Returns { countries, subdivisions }
// subdivisions: { [configId]: { [regionName]: bucket } }
function buildData(slim, cache) {
    const countries = {};
    const subdivisions = {};
    SUBDIVISION_CONFIG.forEach(cfg => subdivisions[cfg.id] = {});

    // Pre-populate all US states so they show even with 0 activities
    US_STATES.forEach(s => subdivisions['us'][s] = newBucket());

    slim.forEach(a => {
        const geo = cache[gridKey(a.l)] || { c: 'Unknown', s: '' };
        const country = geo.c;
        const group = getGroup(a.t);

        if (!countries[country]) countries[country] = newBucket();
        addToBucket(countries[country], group, a);

        const cfg = SUBDIVISION_BY_COUNTRY[country];
        if (cfg && geo.s) {
            if (!subdivisions[cfg.id][geo.s]) subdivisions[cfg.id][geo.s] = newBucket();
            addToBucket(subdivisions[cfg.id][geo.s], group, a);
        }
    });

    return { countries, subdivisions };
}

// ── Sort state ────────────────────────────────────────────────────────────────

const sortState = { col: 'total', dir: 'desc' };

// One sort state per subdivision config id, created lazily
const subdivisionSortStates = {};
function getSortState(id) {
    if (!subdivisionSortStates[id]) subdivisionSortStates[id] = { col: 'total', dir: 'desc' };
    return subdivisionSortStates[id];
}

function sortedEntries(data, state, nameCol) {
    return Object.entries(data).sort(([nameA], [nameB]) => {
        const col = state.col;
        if (col === nameCol) {
            const cmp = nameA.localeCompare(nameB);
            return state.dir === 'asc' ? cmp : -cmp;
        }
        const aVal = metricValue(data[nameA], col);
        const bVal = metricValue(data[nameB], col);
        return state.dir === 'asc' ? aVal - bVal : bVal - aVal;
    });
}

// ── Filters ───────────────────────────────────────────────────────────────────

// Shortcut group buttons — toggle all types in the set at once
const QUICK_GROUPS = {
    'All Run':  ['Run', 'TrailRun', 'VirtualRun'],
    'All Ride': ['Ride', 'GravelRide', 'EBikeRide', 'VirtualRide', 'MountainBikeRide', 'Handcycle', 'Velomobile'],
};

function renderFilters() {
    const container = document.getElementById('strava-filters');
    if (!container) return;

    const typeCounts = {};
    currentSlim.forEach(a => { typeCounts[a.t] = (typeCounts[a.t] || 0) + 1; });
    const allTypes = Object.keys(typeCounts);
    if (allTypes.length === 0) { container.innerHTML = ''; return; }

    // Sort types: respect GROUP_KEYS order within each group, then alphabetically
    const sortedTypes = [...allTypes].sort((a, b) => {
        const ga = GROUP_KEYS.indexOf(getGroup(a));
        const gb = GROUP_KEYS.indexOf(getGroup(b));
        return ga !== gb ? ga - gb : a.localeCompare(b);
    });

    // Quick-group button: active if every present type in the set is active
    const quickGroupHtml = Object.entries(QUICK_GROUPS).map(([label, types]) => {
        const present = types.filter(t => typeCounts[t]);
        if (!present.length) return '';
        const allActive = present.every(t => !deactivatedTypes.has(t));
        return `<button class="filter-all-btn${allActive ? ' active' : ''}" onclick="toggleQuickGroup(${JSON.stringify(types).replace(/"/g, '&quot;')})">${label}</button>`;
    }).join('');

    let pillsHtml = sortedTypes.map(t => {
        const active = !deactivatedTypes.has(t);
        const count  = typeCounts[t];
        return `<button class="filter-pill${active ? ' active' : ''}" onclick="toggleSportType('${t}')">${typeLabel(t)} <span class="filter-pill-count">${count}</span></button>`;
    }).join('');

    const metricHtml = Object.entries(DASH_METRICS).map(([m, { label }]) =>
        `<button type="button" class="metric-toggle-btn${dashboardMetric === m ? ' active' : ''}" aria-pressed="${dashboardMetric === m}" onclick="setDashboardMetric('${m}')">${label}</button>`
    ).join('');

    // On the page: the metric toggle and a one-line summary of the filters
    // with a Filters button. The sport and year pills live in a side panel
    // (filterDrawer()) that slides out from the right; a floating Filters
    // button (#filter-fab) opens it from anywhere once this row is scrolled
    // past.
    const nOff = [...deactivatedTypes].filter(t => typeCounts[t]).length
        + [...deactivatedYears].filter(y => currentSlim.some(a => activityYear(a) === y)).length;
    container.innerHTML = `
        <div class="filter-bar">
            <div class="metric-toggle-row">
                <span class="metric-toggle-label" id="metric-toggle-label">Show stats by</span>
                <div class="metric-toggle" role="group" aria-labelledby="metric-toggle-label">${metricHtml}</div>
            </div>
            <div class="filter-summary" id="filter-summary">
                <span class="filter-summary-text"><span class="filter-summary-label">Showing</span> ${escHtml(filterSummaryText(sortedTypes))}</span>
                ${nOff ? '<button type="button" class="filter-all-btn" onclick="resetDashboardFilters()">Reset</button>' : ''}
                <button type="button" class="filter-open-btn${nOff ? ' is-filtered' : ''}" onclick="openFilterDrawer()" aria-haspopup="dialog">${FILTER_ICON} Filters</button>
            </div>
        </div>`;

    const drawer = filterDrawer();
    // A pill that is pressed is replaced by this render: remember its place
    // so the keyboard focus goes to the new one, not back to <body>.
    const drawerBody = drawer.querySelector('.filter-drawer-body');
    const focusIdx = [...drawerBody.querySelectorAll('button')].indexOf(document.activeElement);
    drawerBody.innerHTML = `
        <section class="filter-drawer-section">
            <h3>Sports</h3>
            <div class="filter-controls">
                <button class="filter-all-btn" onclick="setAllFilters(true)">All</button>
                <button class="filter-all-btn" onclick="setAllFilters(false)">None</button>
                ${quickGroupHtml}
            </div>
            <div class="filter-pills">${pillsHtml}</div>
        </section>
        ${renderYearFilterHtml()}`;
    if (focusIdx >= 0) drawerBody.querySelectorAll('button')[focusIdx]?.focus({ preventScroll: true });
    drawer.querySelector('.filter-drawer-summary').textContent = filterSummaryText(sortedTypes);
    updateFilterFab(nOff);
}

const FILTER_ICON = '<svg class="filter-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M2 3.5h12M4.5 8h7M7 12.5h2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none"/></svg>';

// "All sports · All years", "Run, Trail Run · 2026", "12 of 16 sports · 3 years"
function filterSummaryText(sortedTypes) {
    const onTypes = sortedTypes.filter(t => !deactivatedTypes.has(t));
    const years = [...new Set(currentSlim.map(activityYear).filter(Boolean))].sort().reverse();
    const onYears = years.filter(y => !deactivatedYears.has(y));
    const part = (on, all, noun, label) => {
        if (on.length === all.length) return `All ${noun}`;
        if (!on.length) return `No ${noun}`;
        if (on.length <= 3) return on.map(label).join(', ');
        return `${on.length} of ${all.length} ${noun}`;
    };
    return `${part(onTypes, sortedTypes, 'sports', typeLabel)} · ${part(onYears, years, 'years', y => y)}`;
}

function resetDashboardFilters() {
    deactivatedTypes.clear();
    deactivatedYears.clear();
    renderFilters();
    applyFilters();
    updateMapFilters();
}

// The side panel, built once and appended to <body> so it sits above the
// navbar / app bars.
function filterDrawer() {
    let el = document.getElementById('filter-drawer');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'filter-drawer';
    el.className = 'filter-drawer';
    el.hidden = true;
    el.innerHTML = `
        <div class="filter-drawer-backdrop" onclick="closeFilterDrawer()"></div>
        <aside class="filter-drawer-panel" role="dialog" aria-modal="true" aria-labelledby="filter-drawer-title">
            <header class="filter-drawer-head">
                <div>
                    <h2 id="filter-drawer-title">Filters</h2>
                    <p class="filter-drawer-summary"></p>
                </div>
                <button type="button" class="filter-drawer-close" onclick="closeFilterDrawer()" aria-label="Close filters">✕</button>
            </header>
            <div class="filter-drawer-body"></div>
            <footer class="filter-drawer-foot">
                <p>Filters the summary, charts, tables and Activity Map. Hunters, Eddington, Best Efforts and Goals always count every activity.</p>
                <div class="filter-drawer-actions">
                    <button type="button" class="filter-all-btn" onclick="resetDashboardFilters()">Reset</button>
                    <button type="button" class="filter-drawer-done" onclick="closeFilterDrawer()">Done</button>
                </div>
            </footer>
        </aside>`;
    if (isAppPage()) el.classList.add('app-drawer');
    document.body.appendChild(el);
    document.addEventListener('keydown', ev => { if (ev.key === 'Escape' && !el.hidden) closeFilterDrawer(); });
    // Keep Tab / Shift+Tab inside the panel while it is open. On document,
    // not the panel: focus can be on <body> (after a re-render, or a tap on
    // the panel's text) and Tab must still go into the panel.
    document.addEventListener('keydown', ev => {
        if (ev.key !== 'Tab' || el.hidden || !el.classList.contains('is-open')) return;
        const items = [...el.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
            .filter(n => !n.disabled && n.getClientRects().length > 0);
        if (!items.length) { ev.preventDefault(); return; }
        const first = items[0], last = items[items.length - 1];
        const inside = items.includes(document.activeElement);
        if (ev.shiftKey && (!inside || document.activeElement === first)) {
            ev.preventDefault();
            last.focus();
        } else if (!ev.shiftKey && (!inside || document.activeElement === last)) {
            ev.preventDefault();
            first.focus();
        }
    });
    return el;
}

function openFilterDrawer() {
    const el = filterDrawer();
    // The control that opened the panel gets the focus back on close.
    if (el.hidden) el._opener = document.activeElement;
    el.hidden = false;
    // Locking the page scroll can send iPhone Safari back to the top; the
    // spot is put back on close.
    el._scrollY = window.scrollY;
    document.documentElement.classList.add('filter-drawer-open');
    requestAnimationFrame(() => el.classList.add('is-open'));
    el.querySelector('.filter-drawer-close').focus({ preventScroll: true });
}

function closeFilterDrawer() {
    const el = document.getElementById('filter-drawer');
    if (!el || el.hidden) return;
    el.classList.remove('is-open');
    document.documentElement.classList.remove('filter-drawer-open');
    if (el._scrollY > 40 && window.scrollY < 5) window.scrollTo(0, el._scrollY);
    // Focus back to the opener, or to the page's Filters button when the
    // opener is gone (re-rendered) or hidden (the floating button).
    const opener = el._opener;
    el._opener = null;
    const back = opener && opener.isConnected && opener.getClientRects().length > 0
        ? opener
        : document.querySelector('#filter-summary .filter-open-btn');
    const at = document.activeElement;
    if (back && (!at || at === document.body || el.contains(at))) back.focus({ preventScroll: true });
    setTimeout(() => { if (!el.classList.contains('is-open')) el.hidden = true; }, 220);
}

// Floating Filters button: shown once the page's own Filters row has scrolled
// out of view (and, on the app, only on the Dashboard screen).
function updateFilterFab(nOff) {
    let fab = document.getElementById('filter-fab');
    if (!fab) {
        fab = document.createElement('button');
        fab.type = 'button';
        fab.id = 'filter-fab';
        fab.className = 'filter-fab';
        fab.hidden = true;
        fab.onclick = openFilterDrawer;
        document.body.appendChild(fab);
        const check = () => {
            const row = document.getElementById('filter-summary');
            const shown = !!row && row.offsetParent !== null && row.getBoundingClientRect().bottom < 0;
            fab.hidden = !shown;
        };
        let raf = 0;
        window.addEventListener('scroll', () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; check(); }); }, { passive: true });
        window.addEventListener('hashchange', () => setTimeout(check, 50));
        fab._check = check;
    }
    fab.innerHTML = `${FILTER_ICON} Filters${nOff ? ` <span class="filter-fab-badge">${nOff}</span>` : ''}`;
    fab.classList.toggle('is-filtered', nOff > 0);
    fab._check();
}

// The year filter: one pill per year with activities (newest first), each
// toggled on its own like the sport pills, plus All years / This year.
function renderYearFilterHtml() {
    const yearCounts = {};
    currentSlim.forEach(a => { const y = activityYear(a); if (y) yearCounts[y] = (yearCounts[y] || 0) + 1; });
    const years = Object.keys(yearCounts).sort().reverse();
    if (years.length < 2) return '';
    const thisYear = String(new Date().getFullYear());
    const allOn = years.every(y => !deactivatedYears.has(y));
    const onlyThis = years.every(y => (y === thisYear) !== deactivatedYears.has(y));
    const pills = years.map(y =>
        `<button class="filter-pill filter-year-pill${deactivatedYears.has(y) ? '' : ' active'}" onclick="toggleYearFilter('${y}')">${y} <span class="filter-pill-count">${yearCounts[y]}</span></button>`
    ).join('');
    return `<section class="filter-drawer-section filter-years">
            <h3>Years</h3>
            <div class="filter-controls">
                <button class="filter-all-btn${allOn ? ' active' : ''}" onclick="setYearFilter('all')">All years</button>
                ${yearCounts[thisYear] ? `<button class="filter-all-btn${onlyThis ? ' active' : ''}" onclick="setYearFilter('${thisYear}')">This year</button>` : ''}
            </div>
            <div class="filter-pills filter-year-pills">${pills}</div>
        </section>`;
}

function toggleYearFilter(y) {
    if (deactivatedYears.has(y)) deactivatedYears.delete(y);
    else deactivatedYears.add(y);
    renderFilters();
    applyFilters();
    updateMapFilters();
}

// 'all' switches every year on; a year switches on only that year.
function setYearFilter(only) {
    deactivatedYears.clear();
    if (only !== 'all') {
        currentSlim.forEach(a => { const y = activityYear(a); if (y && y !== only) deactivatedYears.add(y); });
    }
    renderFilters();
    applyFilters();
    updateMapFilters();
}

function toggleQuickGroup(types) {
    const present   = types.filter(t => currentSlim.some(a => a.t === t));
    const allActive = present.every(t => !deactivatedTypes.has(t));
    present.forEach(t => allActive ? deactivatedTypes.add(t) : deactivatedTypes.delete(t));
    renderFilters();
    applyFilters();
    updateMapFilters();
}

function toggleSportType(type) {
    if (deactivatedTypes.has(type)) {
        deactivatedTypes.delete(type);
    } else {
        deactivatedTypes.add(type);
    }
    renderFilters();
    applyFilters();
    updateMapFilters();
}

function setAllFilters(enabled) {
    const typeCounts = {};
    currentSlim.forEach(a => { typeCounts[a.t] = 1; });
    if (enabled) {
        deactivatedTypes.clear();
    } else {
        Object.keys(typeCounts).forEach(t => deactivatedTypes.add(t));
    }
    renderFilters();
    applyFilters();
    updateMapFilters();
}

function applyFilters() {
    const filtered = filtersActive() ? currentSlim.filter(activityShown) : currentSlim;
    saveFilters();

    // With no filter on, show the true KV total (includes non-GPS activities).
    // When filtering, show the filtered GPS count so the number matches what's displayed.
    const displayTotal = filtersActive() ? filtered.length : currentTotal;

    const { countries, subdivisions } = buildData(filtered, currentCache);
    renderSummary(filtered, countries, displayTotal);
    renderTable(countries);
    renderSubdivisions(subdivisions);
    // The app Dashboard's charts (js/insights.js, loaded only on /app/).
    if (typeof renderInsights === 'function') renderInsights(filtered);
    // The app's Travel screens for invited users (js/user-travel.js, /app/ only).
    if (typeof renderUserTravel === 'function') renderUserTravel();
}

// ── Render helpers ────────────────────────────────────────────────────────────

function buildSortableTable(data, state, nameCol, onSort) {
    const headers = [
        { label: nameCol, col: nameCol.toLowerCase() },
        { label: dashboardMetric === 'count' ? 'Total' : DASH_METRICS[dashboardMetric].label, col: 'total' },
        ...GROUP_KEYS.map(g => ({ label: `${GROUP_ICONS[g]} ${g}`, col: g })),
    ];

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label, col }) => {
        const th = document.createElement('th');
        const isActive = state.col === col;
        th.classList.add('sortable');
        if (isActive) th.classList.add('sort-active');

        const indicator = document.createElement('span');
        indicator.className = 'sort-indicator';
        indicator.textContent = isActive ? (state.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';

        th.appendChild(document.createTextNode(label));
        th.appendChild(indicator);
        th.addEventListener('click', () => {
            if (state.col === col) {
                state.dir = state.dir === 'asc' ? 'desc' : 'asc';
            } else {
                state.col = col;
                state.dir = col === nameCol.toLowerCase() ? 'asc' : 'desc';
            }
            onSort();
        });
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    sortedEntries(data, state, nameCol.toLowerCase()).forEach(([name, d]) => {
        const row = document.createElement('tr');
        row.innerHTML = `
            <td>${escHtml(name)}</td>
            <td style="text-align:center"><strong>${formatMetric(metricValue(d, 'total'))}</strong></td>
            ${GROUP_KEYS.map(g => `<td style="text-align:center">${formatMetric(metricValue(d, g))}</td>`).join('')}
        `;
        tbody.appendChild(row);
    });
    table.appendChild(tbody);
    return table;
}

// Attach scroll-shadow detection to a .table-scroll-wrapper element
function initScrollHint(wrapper) {
    function check() {
        const hasScroll = wrapper.scrollWidth > wrapper.clientWidth + 1;
        wrapper.classList.toggle('has-scroll', hasScroll);
        const atEnd = wrapper.scrollLeft + wrapper.clientWidth >= wrapper.scrollWidth - 1;
        wrapper.classList.toggle('scrolled-end', atEnd);
    }
    wrapper.addEventListener('scroll', check);
    check();
}

// `onOpen` fires every time the section is expanded — callers that build
// something expensive (a Leaflet map) use it to lazy-init on first open and to
// re-measure on later ones.
function makeCollapsible(title, contentEl, { collapsed = true, onOpen = null } = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'collapsible-section';

    const header = document.createElement('div');
    header.className = 'collapsible-header';

    // One arrow that CSS turns a quarter when open (.is-open), so it rotates
    // rather than swapping glyphs.
    const arrow = document.createElement('span');
    arrow.className = 'collapsible-arrow';
    arrow.textContent = '▶';
    wrap.classList.toggle('is-open', !collapsed);

    header.appendChild(arrow);
    header.appendChild(document.createTextNode(' ' + title));

    const body = document.createElement('div');
    body.className = 'collapsible-body';
    body.style.display = collapsed ? 'none' : 'block';
    body.appendChild(contentEl);

    header.addEventListener('click', () => {
        const opening = body.style.display === 'none';
        body.style.display = opening ? 'block' : 'none';
        wrap.classList.toggle('is-open', opening);
        // Fade in only on a click: bodies are rebuilt whenever data refreshes,
        // and an always-on animation would flash on every re-render.
        if (opening) {
            body.classList.remove('is-opening');
            void body.offsetWidth; // restart the animation on a quick re-open
            body.classList.add('is-opening');
        }
        if (opening && onOpen) onOpen();
    });
    body.addEventListener('animationend', () => body.classList.remove('is-opening'));

    wrap.appendChild(header);
    wrap.appendChild(body);
    return wrap;
}

// ── Render ────────────────────────────────────────────────────────────────────

function renderSummary(slim, countries, total) {
    const countryCount = Object.keys(countries).length;
    const byCount = dashboardMetric === 'count';
    const groupTotals = {};
    GROUP_KEYS.forEach(g => {
        groupTotals[g] = Object.values(countries).reduce((s, c) => s + metricValue(c, g), 0);
    });
    // Amounts come from the GPS activities; the count total also includes
    // non-GPS activities, which the store doesn't keep.
    const headline = byCount
        ? total
        : Object.values(countries).reduce((s, c) => s + metricValue(c, 'total'), 0);
    // Activities stored before the worker kept moving time have none until
    // the next sync rewrites the store.
    const missingTime = dashboardMetric === 'hours' && slim.length > 0 && !slim.some(a => a.m);
    const headLabel = { count: 'Total Activities', dist: 'Total Miles', hours: 'Total Hours', elev: 'Feet Climbed' }[dashboardMetric];

    document.getElementById('strava-summary').innerHTML = `
        <div class="summary-stats-container">
            <div class="summary-stat strava-total">
                <div class="stat-number-container">
                    <span class="stat-number">${formatMetric(headline)}</span>
                </div>
                <span class="stat-label">${headLabel}</span>
            </div>
            <div class="other-stats strava-group-stats">
                <div class="summary-stat">
                    <div class="stat-number-container">
                        <span class="stat-number">${countryCount}</span>
                    </div>
                    <span class="stat-label">Countries</span>
                </div>
                ${GROUP_KEYS.map(g => `
                <div class="summary-stat">
                    <div class="stat-number-container">
                        <span class="stat-number">${formatMetric(groupTotals[g] || 0)}</span>
                    </div>
                    <span class="stat-label">${GROUP_ICONS[g]} ${g}</span>
                </div>`).join('')}
            </div>
        </div>
        ${missingTime ? '<p class="no-location-note" style="margin-top:8px">Activity durations load with the next sync.</p>' : ''}
    `;
}

function renderTable(countries) {
    const container = document.getElementById('strava-table-container');
    const wasOpen = container.querySelector('.collapsible-body')?.style.display !== 'none';
    container.innerHTML = '';
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(
        buildSortableTable(countries, sortState, 'Country', () => renderTable(countries))
    );
    initScrollHint(wrapper);
    container.appendChild(makeCollapsible('By Country', wrapper, { collapsed: !wasOpen }));
}

// ── Regions: one section, one country at a time ───────────────────────────────
// A single "Regions" section with a country picker (one pill per country that
// has activities, showing its visited-region count) swaps which country's stats
// bar, map and table are shown. The stats bars stay visible; the map + table
// sit behind the section's "Show map" toggle like the hunters above.
//
// Each country's panel is built once and then updated in place: each owns a
// Leaflet map, which re-creating the DOM on every filter toggle would destroy.
// Boundaries are still fetched per country, the first time its map is shown
// (initRegionMap).
const subdivisionSections = {};   // cfg.id → { pill, pillCount, statsBar, detail, mapEl, statusEl, renderTable }
let currentSubdivisions = {};     // last data passed to renderSubdivisions
let regionsSectionEl = null;      // the #regions section, built on first render
let selectedRegionId = null;      // cfg.id currently shown

function regionActivityCount(cfgId) {
    return Object.values(currentSubdivisions[cfgId] || {}).reduce((sum, b) => sum + b.total, 0);
}

function renderSubdivisions(subdivisions) {
    const wrapper = document.getElementById('strava-subdivisions');
    if (!wrapper) return;
    currentSubdivisions = subdivisions;

    // Build every country's panel up front, in config order, so a country whose
    // first activity is geocoded later still lands in the right place.
    if (!regionsSectionEl) {
        regionsSectionEl = buildRegionsSection();
        wrapper.appendChild(regionsSectionEl);
    }

    const available = SUBDIVISION_CONFIG.filter(cfg => regionActivityCount(cfg.id) > 0);
    regionsSectionEl.style.display = available.length ? '' : 'none';
    SUBDIVISION_CONFIG.forEach(cfg => {
        subdivisionSections[cfg.id].pill.hidden = !available.includes(cfg);
    });
    if (!available.length) return;

    available.forEach(cfg => {
        subdivisionSections[cfg.id].renderTable();
        refreshRegionMap(cfg);
        renderRegionStats(cfg);
    });

    // Keep the current pick while it still has activities under the active
    // filters; otherwise (and on first render) show the busiest country.
    if (!available.some(cfg => cfg.id === selectedRegionId)) {
        const busiest = available.reduce((best, cfg) =>
            regionActivityCount(cfg.id) > regionActivityCount(best.id) ? cfg : best);
        selectRegion(busiest.id);
    }
}

function buildRegionsSection() {
    const section = document.createElement('div');
    section.className = 'section regions-section';
    section.id = 'regions';
    section.style.display = 'none';
    section.innerHTML = `
        <h2>Regions <button type="button" class="cache-refresh-btn" id="regions-toggle-btn" onclick="toggleRegions()">Show map</button></h2>
        <div class="region-picker" role="group" aria-label="Country"></div>
        <div class="region-stats"></div>
        <div id="regions-body" style="display:none"></div>`;
    const picker = section.querySelector('.region-picker');
    const statsHost = section.querySelector('.region-stats');
    const body = section.querySelector('#regions-body');

    SUBDIVISION_CONFIG.forEach(cfg => {
        const sec = buildRegionPanel(cfg);
        subdivisionSections[cfg.id] = sec;
        picker.appendChild(sec.pill);
        statsHost.appendChild(sec.statsBar);
        body.appendChild(sec.detail);
    });
    return section;
}

function buildRegionPanel(cfg) {
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'filter-pill region-pill';
    pill.hidden = true;
    pill.setAttribute('aria-pressed', 'false');
    pill.innerHTML = `<span aria-hidden="true">${cfg.flag}</span> ${cfg.country} <span class="filter-pill-count"></span>`;
    pill.addEventListener('click', () => selectRegion(cfg.id));
    const pillCount = pill.querySelector('.filter-pill-count');

    const statsBar = document.createElement('div');
    statsBar.className = 'county-stats-bar';
    statsBar.style.display = 'none';

    const detail = document.createElement('div');
    detail.className = 'region-detail';
    detail.style.display = 'none';

    const mapEl = document.createElement('div');
    mapEl.className = 'region-map';
    mapEl.id = `region-map-${cfg.id}`;
    detail.appendChild(mapEl);

    const legend = document.createElement('div');
    legend.className = 'map-legend';
    legend.style.marginTop = '10px';
    legend.innerHTML = `
        <span class="map-legend-item"><span class="map-legend-dot" style="background:${REGION_COLOR}"></span>Visited</span>
        <span class="map-legend-item"><span class="map-legend-dot" style="background:rgba(255,255,255,0.4)"></span>Not yet visited</span>`;
    detail.appendChild(legend);

    const statusEl = document.createElement('p');
    statusEl.className = 'no-location-note';
    statusEl.style.marginTop = '8px';
    detail.appendChild(statusEl);

    const tableContainer = document.createElement('div');
    detail.appendChild(tableContainer);

    const state = getSortState(cfg.id);
    const renderTable = () => {
        const data = currentSubdivisions[cfg.id] || {};
        tableContainer.innerHTML = '';
        const sw = document.createElement('div');
        sw.className = 'table-scroll-wrapper';
        sw.appendChild(buildSortableTable(data, state, cfg.colLabel, renderTable));
        tableContainer.appendChild(sw);
        initScrollHint(sw);
    };

    return { pill, pillCount, statsBar, detail, mapEl, statusEl, renderTable };
}

function regionsOpen() {
    return document.getElementById('regions-body')?.style.display === 'block';
}

function selectRegion(id) {
    selectedRegionId = id;
    SUBDIVISION_CONFIG.forEach(cfg => {
        const sec = subdivisionSections[cfg.id];
        const on = cfg.id === id;
        sec.pill.classList.toggle('active', on);
        sec.pill.setAttribute('aria-pressed', String(on));
        sec.statsBar.style.display = on ? '' : 'none';
        sec.detail.style.display = on ? '' : 'none';
    });
    const cfg = SUBDIVISION_CONFIG.find(c => c.id === id);
    if (cfg && regionsOpen()) initRegionMap(cfg);
}

// "Show map" for the Regions section: reveals the selected country's map and
// table (building the map on first open, re-measuring it afterwards).
function toggleRegions() {
    const body = document.getElementById('regions-body');
    const btn = document.getElementById('regions-toggle-btn');
    if (!body) return;
    const opening = body.style.display === 'none';
    body.style.display = opening ? 'block' : 'none';
    if (btn) btn.textContent = opening ? 'Hide map' : 'Show map';
    const cfg = SUBDIVISION_CONFIG.find(c => c.id === selectedRegionId);
    if (opening && cfg) initRegionMap(cfg);
}

// ── Region maps ───────────────────────────────────────────────────────────────
//
// One map per subdivision table: the country's first-level regions, filled
// green where an activity has been recorded and left faint where none has.
// Boundaries come from /data/admin1/<id>.geojson, built by
// scripts/build-admin1-regions.py from Natural Earth.
//
// A region counts as visited when a geocoded subdivision name from the table
// matches one of its polygon's aliases. Nominatim's English spellings are baked
// into those aliases, but anything unanticipated is resolved geometrically
// instead — see buildRegionLookup.

const REGION_COLOR = '#4CAF50';
const regionMaps = {};       // cfg.id → live map state, created on first open
const regionGeoJsonCache = {};  // cfg.id → Promise<geojson>

// Accent-free, punctuation-free lowercase form. Must stay in step with norm()
// in scripts/build-admin1-regions.py, which normalises the baked-in aliases.
function normRegionName(s) {
    return (s || '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

// Lookup key for one subdivision name. cleanSubdivision() first, so a cache
// entry saved before it existed ("Yunnan Province") keys the same as a fresh
// one ("Yunnan").
function regionKey(name) {
    return normRegionName(cleanSubdivision(name || ''));
}

function loadRegionGeoJson(id) {
    if (!regionGeoJsonCache[id]) {
        regionGeoJsonCache[id] = fetch(`/data/admin1/${id}.geojson`).then(res => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json();
        });
    }
    return regionGeoJsonCache[id];
}

function setRegionStatus(cfg, msg) {
    const sec = subdivisionSections[cfg.id];
    if (sec) sec.statusEl.textContent = msg;
}

// normalised subdivision name → polygon id.
//
// Starts from the aliases in the GeoJSON, then falls back to geometry for any
// name the geocoder produced that they don't cover: take one activity recorded
// under that name and see which region actually contains it. That way a new
// spelling from Nominatim fixes itself instead of leaving a hole in the map.
function buildRegionLookup(cfg, geojson) {
    const byAlias = {};
    geojson.features.forEach(f => {
        (f.properties.aliases || []).forEach(a => { byAlias[normRegionName(a)] = f.properties.id; });
    });

    const unresolved = new Map();   // normalised name → sample [lat, lng]
    currentSlim.forEach(a => {
        if (!a.l) return;
        const geo = currentCache[gridKey(a.l)];
        if (!geo || !geo.s || !cfg.names.includes(geo.c)) return;
        const n = regionKey(geo.s);
        if (byAlias[n] || unresolved.has(n)) return;
        unresolved.set(n, a.l);
    });

    unresolved.forEach(([lat, lng], n) => {
        const hit = geojson.features.find(f => pointInFeature(lat, lng, f));
        if (hit) {
            byAlias[n] = hit.properties.id;
            dbg(`Region map (${cfg.id}): "${n}" matched to ${hit.properties.name} by location`);
        } else {
            dbg(`Region map (${cfg.id}): no polygon matches "${n}"`);
        }
    });

    return byAlias;
}

// Roll the subdivision table up into per-polygon totals. Two table rows can
// land on one polygon (a region the geocoder names two ways), so merge rather
// than overwrite.
function computeRegionVisited(cfg) {
    const state = regionMaps[cfg.id];
    const data = currentSubdivisions[cfg.id] || {};
    const visited = {};
    let unmatched = 0;
    Object.entries(data).forEach(([name, bucket]) => {
        if (!bucket.total) return;
        const id = state.byAlias[regionKey(name)];
        if (!id) { unmatched++; return; }
        if (!visited[id]) visited[id] = newBucket();
        mergeBucket(visited[id], bucket);
    });
    state.visited = visited;
    // Rows we couldn't place on the map are still regions that were visited,
    // so they count towards the stats even though nothing lights up for them.
    state.unmatched = unmatched;
}

function regionStyle(cfg, feature) {
    const state = regionMaps[cfg.id];
    return state.visited[feature.properties.id]
        ? { fillColor: REGION_COLOR, fillOpacity: 0.45, color: REGION_COLOR, weight: 0.8 }
        : faintPolyStyle(state.isDark);
}

function regionPopupHtml(cfg, feature) {
    const state = regionMaps[cfg.id];
    const v = state.visited[feature.properties.id];
    const name = feature.properties.name;
    if (!v) {
        return `
            <div class="activity-popup-inner">
                <div class="activity-popup-type" style="color:#aaa">${cfg.flag} ${cfg.colLabel}</div>
                <div class="activity-popup-name">${escHtml(name)}</div>
                <div class="activity-popup-date" style="color:#888">No activities yet</div>
            </div>`;
    }
    const unit = DASH_METRICS[dashboardMetric].unit;
    const acts = `${v.total.toLocaleString()} ${v.total === 1 ? 'activity' : 'activities'}`;
    const breakdown = GROUP_KEYS
        .filter(g => v[g])
        .map(g => `${GROUP_ICONS[g]} ${unit ? `${formatMetric(metricValue(v, g))} ${unit}` : v[g]}`)
        .join(' · ');
    const totalLine = unit ? `${formatMetric(metricValue(v, 'total'))} ${unit} · ${acts}` : acts;
    return `
        <div class="activity-popup-inner">
            <div class="activity-popup-type" style="color:${REGION_COLOR}">${cfg.flag} ${cfg.colLabel}</div>
            <div class="activity-popup-name">${escHtml(name)}</div>
            <div class="activity-popup-date">${totalLine}</div>
            ${breakdown ? `<div class="activity-popup-date">${breakdown}</div>` : ''}
        </div>`;
}

function renderRegionStats(cfg) {
    const sec = subdivisionSections[cfg.id];
    if (!sec) return;
    const data = currentSubdivisions[cfg.id] || {};
    const buckets = Object.values(data);
    const activities = buckets.reduce((sum, b) => sum + b.total, 0);
    const state = regionMaps[cfg.id];
    const total = state?.total;   // only known once the boundaries load

    // Count regions, not table rows: the geocoder can name one region two ways
    // (a stale "Yunnan Province" alongside a fresh "Yunnan"), and both light up
    // the same polygon. Before the boundaries load, rows are all we have.
    const visited = state?.layer
        ? Object.keys(state.visited).length + state.unmatched
        : buckets.filter(b => b.total > 0).length;

    sec.pillCount.textContent = visited.toLocaleString();
    sec.pill.title = `${visited.toLocaleString()} ${cfg.colLabel.toLowerCase()}${visited === 1 ? '' : 's'} visited`;

    const items = [[visited.toLocaleString(), `${cfg.colLabel}s Visited`]];
    if (total) {
        items.push([total.toLocaleString(), `Total ${cfg.colLabel}s`]);
        items.push([`${((visited / total) * 100).toFixed(1)}%`, 'Complete']);
    }
    if (dashboardMetric !== 'count') {
        items.push([formatMetric(buckets.reduce((sum, b) => sum + metricValue(b, 'total'), 0)),
            dashboardMetric === 'elev' ? 'Feet Climbed' : DASH_METRICS[dashboardMetric].label]);
    } else {
        items.push([activities.toLocaleString(), 'Activities']);
    }

    sec.statsBar.innerHTML = items.map(([num, label]) => `
        <div class="county-stat-item">
            <span class="county-stat-number">${num}</span>
            <span class="county-stat-label">${label}</span>
        </div>`).join('');
}

// Re-colour an already-built map after a filter change or a geocoding pass.
function refreshRegionMap(cfg) {
    const state = regionMaps[cfg.id];
    if (!state || !state.layer) return;
    computeRegionVisited(cfg);
    state.layer.setStyle(f => regionStyle(cfg, f));
}

// Called every time the collapsible opens: builds the map the first time,
// re-measures it afterwards (Leaflet caches the size of a hidden container).
async function initRegionMap(cfg) {
    const sec = subdivisionSections[cfg.id];
    if (!sec) return;

    const existing = regionMaps[cfg.id];
    if (existing) {
        if (existing.map) setTimeout(() => existing.map.invalidateSize(), 50);
        return;   // still loading, or already built
    }

    const state = regionMaps[cfg.id] = { map: null, layer: null, isDark: true, byAlias: {}, visited: {}, total: 0 };

    setRegionStatus(cfg, 'Loading region boundaries…');
    dbg(`Region map (${cfg.id}): loading boundaries…`);
    let geojson;
    try {
        geojson = await loadRegionGeoJson(cfg.id);
    } catch (err) {
        delete regionMaps[cfg.id];
        setRegionStatus(cfg, 'Failed to load region boundaries.');
        dbg(`Region map (${cfg.id}) load error: ${err.message}`);
        return;
    }

    state.total = geojson.features.length;
    state.byAlias = buildRegionLookup(cfg, geojson);
    computeRegionVisited(cfg);

    const [lat, lng, zoom] = cfg.view;
    const map = L.map(sec.mapEl, {
        tap: false,  // avoid Leaflet's synthetic-click delay, which breaks the fullscreen gesture on mobile
        fullscreenControl: true,
        fullscreenControlOptions: { position: 'topleft' },
    }).setView([lat, lng], zoom);
    state.map = map;

    setupStravaBasemaps(map, {
        onThemeChange: (isDark) => {
            state.isDark = isDark;
            if (state.layer) state.layer.setStyle(f => regionStyle(cfg, f));
        },
    });
    new LocationControl().addTo(map);

    state.layer = L.geoJSON(geojson, {
        style: f => regionStyle(cfg, f),
        onEachFeature: (feature, layer) => {
            layer.bindPopup(() => regionPopupHtml(cfg, feature), { className: 'activity-popup' });
            layer.on('mouseover', function () {
                this.setStyle({ fillOpacity: state.visited[feature.properties.id] ? 0.65 : 0.2 });
            });
            layer.on('mouseout', function () { this.setStyle(regionStyle(cfg, feature)); });
        },
    }).addTo(map);

    map.fitBounds(cfg.bounds || state.layer.getBounds(), { padding: [12, 12] });

    renderRegionStats(cfg);

    // Only this country's routes — the full overlay is thousands of activities
    // and all but a handful would be off-screen anyway.
    setRegionStatus(cfg, 'Loading activity routes…');
    await addPolylineOverlay(map, {
        interactive: true,
        filter: slim => !!slim.l && cfg.names.includes(currentCache[gridKey(slim.l)]?.c),
    });
    setRegionStatus(cfg, '');

    setTimeout(() => map.invalidateSize(), 50);
    dbg(`Region map (${cfg.id}) rendered: ${Object.keys(state.visited).length} / ${state.total} visited`);
}

// ── County Hunter ─────────────────────────────────────────────────────────────

const LSAD_NAMES = {
    '06': 'County',        '07': 'city',          '11': 'Census Area',
    '12': 'Borough',       '13': 'City and Borough', '15': 'Parish',
    '25': 'city',
};

const STATE_ABBR = {
    '01':'AL','02':'AK','04':'AZ','05':'AR','06':'CA','08':'CO','09':'CT',
    '10':'DE','11':'DC','12':'FL','13':'GA','15':'HI','16':'ID','17':'IL',
    '18':'IN','19':'IA','20':'KS','21':'KY','22':'LA','23':'ME','24':'MD',
    '25':'MA','26':'MI','27':'MN','28':'MS','29':'MO','30':'MT','31':'NE',
    '32':'NV','33':'NH','34':'NJ','35':'NM','36':'NY','37':'NC','38':'ND',
    '39':'OH','40':'OK','41':'OR','42':'PA','44':'RI','45':'SC','46':'SD',
    '47':'TN','48':'TX','49':'UT','50':'VT','51':'VA','53':'WA','54':'WV',
    '55':'WI','56':'WY','72':'PR',
};

let countyMap = null;
let countyMapInitialized = false;
let visitedFips = new Set();
let countyDiscoveries = {};  // fips → { actId, actName, date }
let countyProcessedIds = new Set();
let stateCountyTotals = null;  // stateAbbr → total county count — computed once from GeoJSON
let stateFocusLayer = null;    // currently-focused state outline overlay (cleared on next map interaction)
let countyGeoJsonLayer = null; // GeoJSON layer reference so we can restyle on basemap change
let countyMapIsDark = true;    // tracks active basemap so unvisited county strokes contrast

// One init in flight per map hunter: a hide-then-show (or a post-sync rebuild)
// while the first init still loads reuses it instead of starting a second.
const hunterInits = {};
function initOnce(key, init) {
    if (!hunterInits[key]) {
        hunterInits[key] = init()
            .catch(err => dbg(`${key} init error: ${err.message}`))
            .finally(() => { delete hunterInits[key]; });
    }
    return hunterInits[key];
}

function toggleCountyMap() {
    const section = document.getElementById('county-section');
    const btn = document.getElementById('county-toggle-btn');
    if (!section) return;

    const opening = section.style.display === 'none';
    section.style.display = opening ? 'block' : 'none';
    if (btn) btn.textContent = opening ? 'Hide map' : 'Show map';

    if (opening && !countyMapInitialized) {
        initOnce('county', initCountyMap);
    } else if (opening && countyMap) {
        setTimeout(() => countyMap.invalidateSize(), 50);
    }
}

async function initCountyMap() {
    setCountyStatus('Loading county boundaries…');
    dbg('County map: loading GeoJSON + saved data…');

    let geojson, saved;
    try {
        [geojson, saved] = await Promise.all([
            fetch('/data/counties-us.json').then(r => r.json()),
            fetch(`${WORKER_URL}/counties/all`).then(r => r.json()),
        ]);
    } catch (err) {
        dbg(`County map load error: ${err.message}`);
        setCountyStatus('Failed to load county data.');
        return;
    }

    // Filter out nulls — NaN serialises to null in JSON, guard against corrupt saves
    visitedFips        = new Set((saved.fips         || []).filter(Boolean));
    countyProcessedIds = new Set((saved.processedIds || []).filter(Boolean));
    countyDiscoveries  = saved.discoveries || {};
    // First visits picked before same-day activities were ordered by start
    // time: rebuild them with the backfill below (visited counties stay).
    if (discoveryOrderStale(saved)) countyDiscoveries = {};
    dbg(`County cache: ${visitedFips.size} counties, ${countyProcessedIds.size} processed activities`);

    const counties = preprocessCounties(geojson);
    const index = buildSpatialIndex(counties);

    if (!stateCountyTotals) {
        stateCountyTotals = {};
        for (const f of geojson.features) {
            const abbr = STATE_ABBR[f.properties.STATEFP] || f.properties.STATEFP;
            stateCountyTotals[abbr] = (stateCountyTotals[abbr] || 0) + 1;
        }
    }

    // One-time backfill: if we have visited counties but no discovery data,
    // re-scan all activities oldest-first to build the discovery mapping.
    const needsBackfill = visitedFips.size > 0 && Object.keys(countyDiscoveries).length === 0;
    if (needsBackfill) {
        dbg('County discoveries: backfilling from all activities…');
        const allWithPolylines = [...currentSlim].filter(a => a.i && a.p)
            .sort(byStartTime);  // oldest first
        const backfillResult = await detectCountiesBackfill(allWithPolylines, counties, index);
        countyDiscoveries = backfillResult;
        dbg(`County discoveries backfill: ${Object.keys(countyDiscoveries).length} counties mapped`);
        await saveCountiesToWorker();
    }

    // Only process activities with polylines not yet analysed — oldest-first so discovery date = first visit
    const unprocessed = currentSlim.filter(a => a.i && a.p && !countyProcessedIds.has(a.i))
        .sort(byStartTime);
    dbg(`County detection: ${unprocessed.length} new activities to process`);

    if (unprocessed.length > 0) {
        const { newFips, newDiscoveries } = await detectCountiesAsync(unprocessed, counties, index);

        newFips.forEach(f => visitedFips.add(f));
        Object.assign(countyDiscoveries, newDiscoveries);
        unprocessed.forEach(a => countyProcessedIds.add(a.i));

        dbg(`County detection done: +${newFips.size} new (${visitedFips.size} total)`);
        await saveCountiesToWorker();
    }

    // Build Leaflet map centred on the contiguous US
    // SVG renderer (default) — GeoJSON mouse events don't work reliably on canvas
    countyMap = L.map('county-map', {
        tap: false,  // avoid Leaflet's synthetic-click delay, which breaks the fullscreen gesture on mobile
        fullscreenControl: true,
        fullscreenControlOptions: { position: 'topleft' },
    }).setView([38, -96], 4);

    const { darkLayer } = setupStravaBasemaps(countyMap);

    // Re-style unvisited counties when the basemap changes so their outlines
    // stay readable on both dark and light tiles.
    countyMap.on('baselayerchange', (e) => {
        countyMapIsDark = (e.layer === darkLayer);
        restyleUnvisitedCounties();
    });

    new LocationControl().addTo(countyMap);

    setCountyStatus('Loading activity routes…');
    await addPolylineOverlay(countyMap, { interactive: true });

    renderCountyMap(geojson);
    renderCountyStats();
    renderRecentCounties(geojson);
    renderStateCompletion();

    countyMapInitialized = true;
    setCountyStatus('');
    dbg(`County map rendered: ${visitedFips.size} visited`);
}

// ── County detection helpers ──────────────────────────────────────────────────

function preprocessCounties(geojson) {
    return geojson.features.map(feature => ({
        fips: feature.properties.GEOID,   // 5-digit FIPS, e.g. "08013"
        feature,
        bbox: computeFeatureBbox(feature),
    }));
}

function computeFeatureBbox(feature) {
    let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
    const scan = ring => ring.forEach(([lng, lat]) => {
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
    });
    const { type, coordinates } = feature.geometry;
    if (type === 'Polygon') coordinates.forEach(scan);
    else if (type === 'MultiPolygon') coordinates.forEach(poly => poly.forEach(scan));
    return { minLng, maxLng, minLat, maxLat };
}

// 1° × 1° spatial grid — each cell lists counties whose bbox overlaps it.
// Eliminates ~99% of county candidates per point before running ray casting.
function buildSpatialIndex(counties) {
    const index = {};
    counties.forEach(county => {
        const { minLng, maxLng, minLat, maxLat } = county.bbox;
        for (let lng = Math.floor(minLng); lng <= Math.floor(maxLng); lng++) {
            for (let lat = Math.floor(minLat); lat <= Math.floor(maxLat); lat++) {
                const key = `${lng},${lat}`;
                if (!index[key]) index[key] = [];
                index[key].push(county);
            }
        }
    });
    return index;
}

// Process activities in chunks, yielding to the browser every 50 to keep the UI
// responsive. Samples every 3rd decoded polyline point — accurate enough for
// county-level detection since summary polylines are already simplified.
// worker.js runs a port of this (and of detectParksAsync / detectMetrosAsync)
// after every sync: detectPolygonHunter. Change both together.
async function detectCountiesAsync(activities, counties, index) {
    const newFips = new Set();
    const newDiscoveries = {};  // fips → { actId, actName, date }
    for (let i = 0; i < activities.length; i++) {
        if (i % 50 === 0) {
            setCountyStatus(`Detecting counties… ${i} / ${activities.length}`);
            await new Promise(r => setTimeout(r, 0));
        }
        const act = activities[i];
        const points = decodePolyline(act.p);
        for (let j = 0; j < points.length; j += 3) {
            const [lat, lng] = points[j];
            const candidates = index[`${Math.floor(lng)},${Math.floor(lat)}`];
            if (!candidates) continue;
            for (const county of candidates) {
                if (visitedFips.has(county.fips) || newFips.has(county.fips)) continue;
                const b = county.bbox;
                if (lng < b.minLng || lng > b.maxLng || lat < b.minLat || lat > b.maxLat) continue;
                if (pointInFeature(lat, lng, county.feature)) {
                    newFips.add(county.fips);
                    newDiscoveries[county.fips] = { actId: act.i, actName: act.n || 'Untitled', date: act.d || '' };
                }
            }
        }
    }
    return { newFips, newDiscoveries };
}

// One-time backfill: scan all activities oldest-first to find which activity
// first passed through each already-visited county.
async function detectCountiesBackfill(activities, counties, index) {
    const discoveries = {};
    const found = new Set();
    for (let i = 0; i < activities.length; i++) {
        if (i % 50 === 0) {
            setCountyStatus(`Building discovery history… ${i} / ${activities.length}`);
            await new Promise(r => setTimeout(r, 0));
        }
        const act = activities[i];
        const points = decodePolyline(act.p);
        for (let j = 0; j < points.length; j += 3) {
            const [lat, lng] = points[j];
            const candidates = index[`${Math.floor(lng)},${Math.floor(lat)}`];
            if (!candidates) continue;
            for (const county of candidates) {
                if (found.has(county.fips)) continue;
                if (!visitedFips.has(county.fips)) continue;  // only backfill known-visited counties
                const b = county.bbox;
                if (lng < b.minLng || lng > b.maxLng || lat < b.minLat || lat > b.maxLat) continue;
                if (pointInFeature(lat, lng, county.feature)) {
                    found.add(county.fips);
                    discoveries[county.fips] = { actId: act.i, actName: act.n || 'Untitled', date: act.d || '' };
                }
            }
        }
    }
    return discoveries;
}

function pointInFeature(lat, lng, feature) {
    const { type, coordinates } = feature.geometry;
    if (type === 'Polygon') return pointInRing(lat, lng, coordinates[0]);
    if (type === 'MultiPolygon') return coordinates.some(poly => pointInRing(lat, lng, poly[0]));
    return false;
}

// Standard ray-casting point-in-polygon.
// GeoJSON rings use [longitude, latitude] order.
function pointInRing(lat, lng, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        if ((yi > lat) !== (yj > lat) && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi) {
            inside = !inside;
        }
    }
    return inside;
}

// ── County rendering ──────────────────────────────────────────────────────────

// Returns a Set of state FIPS codes (e.g. '08' for Colorado) where every
// county has been visited. Used to highlight fully-completed states in gold
// on the map.
function getCompletedStateFips() {
    if (!stateCountyTotals) return new Set();
    const visitedPerState = {};
    for (const fips of visitedFips) {
        const abbr = STATE_ABBR[fips.slice(0, 2)] || fips.slice(0, 2);
        visitedPerState[abbr] = (visitedPerState[abbr] || 0) + 1;
    }
    const completedAbbrs = new Set(
        Object.entries(visitedPerState)
            .filter(([abbr, n]) => n >= (stateCountyTotals[abbr] || Infinity))
            .map(([abbr]) => abbr)
    );
    // Convert back to FIPS prefixes for fast lookup against feature.STATEFP
    const completedFips = new Set();
    for (const [fp, abbr] of Object.entries(STATE_ABBR)) {
        if (completedAbbrs.has(abbr)) completedFips.add(fp);
    }
    return completedFips;
}

// Style for a single county feature. Centralised so basemap-change events
// can re-apply it without duplicating the rules.
function countyStyle(feature, completedFips) {
    const visited = visitedFips.has(feature.properties.GEOID);
    const goldState = visited && completedFips.has(feature.properties.STATEFP);
    if (goldState) {
        return { fillColor: '#FFD700', fillOpacity: 0.55, color: '#FFD700', weight: 0.8 };
    }
    if (visited) {
        return { fillColor: '#4CAF50', fillOpacity: 0.45, color: '#4CAF50', weight: 0.8 };
    }
    // Unvisited county outlines need to contrast with whichever basemap is
    // active: faint white against dark, darker grey at higher weight against
    // any of the light basemaps.
    return countyMapIsDark
        ? { fillColor: '#ffffff', fillOpacity: 0, color: 'rgba(255,255,255,0.12)', weight: 0.4 }
        : { fillColor: '#ffffff', fillOpacity: 0, color: 'rgba(30,30,30,0.55)',    weight: 0.6 };
}

function restyleUnvisitedCounties() {
    if (!countyGeoJsonLayer) return;
    const completedFips = getCompletedStateFips();
    countyGeoJsonLayer.setStyle(feature => countyStyle(feature, completedFips));
}

function renderCountyMap(geojson) {
    const completedFips = getCompletedStateFips();
    countyGeoJsonLayer = L.geoJSON(geojson, {
        style: feature => countyStyle(feature, completedFips),
        onEachFeature: (feature, layer) => {
            const { GEOID, STATEFP, NAME, LSAD } = feature.properties;
            const visited = visitedFips.has(GEOID);
            const goldState = visited && completedFips.has(STATEFP);
            const state = STATE_ABBR[STATEFP] || STATEFP || '?';
            const lsad  = LSAD_NAMES[LSAD] || 'County';
            if (visited) {
                const disc = countyDiscoveries[GEOID];
                const discLine = disc
                    ? `<div class="activity-popup-date">First visited: ${escHtml(disc.date || '?')}<br>${escHtml(disc.actName)}</div>`
                    : `<div class="activity-popup-date">FIPS ${escHtml(GEOID)}</div>`;
                const tagColor = goldState ? '#FFD700' : '#4CAF50';
                const baseFill = goldState ? 0.55 : 0.45;
                const hoverFill = goldState ? 0.85 : 0.72;
                layer.bindPopup(`
                    <div class="activity-popup-inner">
                        <div class="activity-popup-type" style="color:${tagColor}">${escHtml(state)}${goldState ? ' ★' : ''}</div>
                        <div class="activity-popup-name">${escHtml(NAME)} ${lsad}</div>
                        ${discLine}
                    </div>`, { className: 'activity-popup' });
                layer.on('mouseover', function () { this.setStyle({ fillOpacity: hoverFill }); });
                layer.on('mouseout',  function () { this.setStyle({ fillOpacity: baseFill }); });
            } else {
                layer.bindPopup(`
                    <div class="activity-popup-inner">
                        <div class="activity-popup-type" style="color:#aaa">${escHtml(state)}</div>
                        <div class="activity-popup-name">${escHtml(NAME)} ${lsad}</div>
                        <div class="activity-popup-date" style="color:#888">Not yet visited</div>
                    </div>`, { className: 'activity-popup' });
                layer.on('mouseover', function () {
                    // Stronger hover on light maps so the county actually highlights
                    this.setStyle({
                        fillColor:   countyMapIsDark ? '#ffffff' : '#1e1e1e',
                        fillOpacity: countyMapIsDark ? 0.08 : 0.18,
                    });
                });
                layer.on('mouseout', function () { this.setStyle({ fillOpacity: 0 }); });
            }
        },
    }).addTo(countyMap);
}

function renderCountyStats() {
    const el = document.getElementById('county-stats-bar');
    if (!el) return;
    const total = 3233;
    const pct = ((visitedFips.size / total) * 100).toFixed(1);
    el.innerHTML = `
        <div class="county-stat-item">
            <span class="county-stat-number">${visitedFips.size.toLocaleString()}</span>
            <span class="county-stat-label">Counties Visited</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${total.toLocaleString()}</span>
            <span class="county-stat-label">Total US Counties</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${pct}%</span>
            <span class="county-stat-label">Complete</span>
        </div>`;
}

const countySortState = { col: 'date', dir: 'desc' };
let countyGeoJsonRef = null;  // stash for re-renders

function renderRecentCounties(geojson) {
    const el = document.getElementById('county-recent-table');
    if (!el || !Object.keys(countyDiscoveries).length) return;
    if (geojson) countyGeoJsonRef = geojson;
    if (!countyGeoJsonRef) return;

    // Build a FIPS → county-info lookup from the GeoJSON
    const fipsInfo = {};
    for (const f of countyGeoJsonRef.features) {
        const { GEOID, STATEFP, NAME, LSAD } = f.properties;
        fipsInfo[GEOID] = { name: NAME, state: STATE_ABBR[STATEFP] || STATEFP, lsad: LSAD_NAMES[LSAD] || 'County' };
    }

    let rows = Object.entries(countyDiscoveries)
        .filter(([fips]) => fipsInfo[fips])
        .map(([fips, disc]) => ({ fips, disc, info: fipsInfo[fips] }));

    // Sort based on current state
    rows.sort((a, b) => {
        const dir = countySortState.dir === 'asc' ? 1 : -1;
        switch (countySortState.col) {
            case 'county': return dir * `${a.info.name} ${a.info.lsad}`.localeCompare(`${b.info.name} ${b.info.lsad}`);
            case 'state': return dir * a.info.state.localeCompare(b.info.state);
            case 'activity': return dir * (a.disc.actName || '').localeCompare(b.disc.actName || '');
            case 'date': {
                const dateCmp = (a.disc.date || '').localeCompare(b.disc.date || '');
                if (dateCmp !== 0) return dir * dateCmp;
                // Same date — tiebreak by activity ID (Strava IDs are auto-incrementing)
                return dir * ((a.disc.actId || 0) - (b.disc.actId || 0));
            }
            default: return 0;
        }
    });

    rows = rows.slice(0, 20);
    if (!rows.length) return;

    const headers = [
        { label: 'County', col: 'county' },
        { label: 'State', col: 'state' },
        { label: 'Discovered By', col: 'activity' },
        { label: 'Date', col: 'date' },
    ];

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label, col }) => {
        const th = document.createElement('th');
        const isActive = countySortState.col === col;
        th.classList.add('sortable');
        if (isActive) th.classList.add('sort-active');

        const indicator = document.createElement('span');
        indicator.className = 'sort-indicator';
        indicator.textContent = isActive ? (countySortState.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';

        th.appendChild(document.createTextNode(label));
        th.appendChild(indicator);
        th.addEventListener('click', () => {
            if (countySortState.col === col) {
                countySortState.dir = countySortState.dir === 'asc' ? 'desc' : 'asc';
            } else {
                countySortState.col = col;
                countySortState.dir = col === 'county' || col === 'state' ? 'asc' : 'desc';
            }
            renderRecentCounties();
        });
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const { disc, info } of rows) {
        const href = disc.actId ? `https://www.strava.com/activities/${disc.actId}` : null;
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${escHtml(info.name)} ${escHtml(info.lsad)}</td>
            <td>${escHtml(info.state)}</td>
            <td>${href
                ? `<a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(disc.actName)}</a>`
                : escHtml(disc.actName)}</td>
            <td>${disc.date ? formatActivityDate(disc.date) : '—'}</td>`;
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);

    const wasOpen = el.querySelector('.collapsible-body')?.style.display !== 'none';
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`Recently Discovered (${rows.length})`, wrapper, { collapsed: !wasOpen }));
}

async function saveCountiesToWorker() {
    try {
        const res = await savePost('/counties/save', {
            fips: [...visitedFips],
            processedIds: [...countyProcessedIds],
            discoveries: countyDiscoveries,
            order: discoveryOrderStamp(),
        });
        if (!res) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        dbg(`County data saved: ${data.counties} counties`);
    } catch (err) {
        dbg(`County save failed: ${err.message}`);
    }
}

// Animate the county map to fit a state and outline it. Any user interaction
// (drag, click, zoom) on the map clears the highlight and lets them pan freely.
function focusOnState(stateAbbr) {
    if (!countyMap || !countyGeoJsonRef) return;
    clearStateFocus();

    const stateFp = Object.entries(STATE_ABBR).find(([, abbr]) => abbr === stateAbbr)?.[0];
    if (!stateFp) return;
    const features = countyGeoJsonRef.features.filter(f => f.properties.STATEFP === stateFp);
    if (!features.length) return;

    // Bright cyan stroke that sits on top of both green and gold counties
    stateFocusLayer = L.geoJSON({ type: 'FeatureCollection', features }, {
        style: { color: '#00E5FF', weight: 3, fillOpacity: 0, opacity: 0.95 },
        interactive: false,
    }).addTo(countyMap);
    stateFocusLayer.bringToFront();

    countyMap.flyToBounds(stateFocusLayer.getBounds(), { padding: [40, 40], duration: 0.8 });

    // Wait for the programmatic flight to finish, then attach user-interaction
    // listeners that clear the focus on the next pan/click/zoom.
    countyMap.once('moveend', () => {
        countyMap.on('dragstart', clearStateFocus);
        countyMap.on('zoomstart', clearStateFocus);
        countyMap.on('click',      clearStateFocus);
    });
}

function clearStateFocus() {
    if (!stateFocusLayer || !countyMap) return;
    countyMap.off('dragstart', clearStateFocus);
    countyMap.off('zoomstart', clearStateFocus);
    countyMap.off('click',      clearStateFocus);
    countyMap.removeLayer(stateFocusLayer);
    stateFocusLayer = null;
}

const countyStateSortState = { col: 'pct', dir: 'desc' };

function renderStateCompletion() {
    const el = document.getElementById('county-state-table');
    if (!el || !stateCountyTotals) return;

    const visitedPerState = {};
    for (const fips of visitedFips) {
        const abbr = STATE_ABBR[fips.slice(0, 2)] || fips.slice(0, 2);
        visitedPerState[abbr] = (visitedPerState[abbr] || 0) + 1;
    }

    const rows = Object.entries(visitedPerState)
        .map(([abbr, visited]) => ({ abbr, visited, total: stateCountyTotals[abbr] || 0, pct: visited / (stateCountyTotals[abbr] || 1) }))
        .filter(r => r.total > 0);

    rows.sort((a, b) => {
        const dir = countyStateSortState.dir === 'asc' ? 1 : -1;
        switch (countyStateSortState.col) {
            case 'state': return dir * a.abbr.localeCompare(b.abbr);
            case 'visited': return dir * (a.visited - b.visited);
            case 'total': return dir * (a.total - b.total);
            case 'pct': return dir * (a.pct - b.pct);
            default: return 0;
        }
    });

    if (!rows.length) return;

    const headers = [
        { label: 'State', col: 'state' },
        { label: 'Visited', col: 'visited' },
        { label: 'Total', col: 'total' },
        { label: '% Complete', col: 'pct' },
    ];

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label, col }) => {
        const th = document.createElement('th');
        const isActive = countyStateSortState.col === col;
        th.classList.add('sortable');
        if (isActive) th.classList.add('sort-active');
        if (label !== 'State') th.style.textAlign = 'center';

        const indicator = document.createElement('span');
        indicator.className = 'sort-indicator';
        indicator.textContent = isActive ? (countyStateSortState.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';

        th.appendChild(document.createTextNode(label));
        th.appendChild(indicator);
        th.addEventListener('click', () => {
            if (countyStateSortState.col === col) {
                countyStateSortState.dir = countyStateSortState.dir === 'asc' ? 'desc' : 'asc';
            } else {
                countyStateSortState.col = col;
                countyStateSortState.dir = col === 'state' ? 'asc' : 'desc';
            }
            renderStateCompletion();
        });
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const { abbr, visited, total } of rows) {
        const pct = ((visited / total) * 100).toFixed(1);
        const complete = visited === total;
        const tr = document.createElement('tr');
        tr.className = 'state-row';
        tr.innerHTML = `
            <td>${abbr}${complete ? ' <span style="color:#FFD700">★</span>' : ''}</td>
            <td style="text-align:center">${visited}</td>
            <td style="text-align:center">${total}</td>
            <td style="text-align:center">${pct}%</td>`;
        tr.title = `Click to focus the map on ${abbr}`;
        tr.addEventListener('click', () => focusOnState(abbr));
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);

    const wasOpen = el.querySelector('.collapsible-body')?.style.display !== 'none';
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`State Progress (${rows.length} states)`, wrapper, { collapsed: !wasOpen }));
}

function setCountyStatus(msg) {
    const el = document.getElementById('county-status');
    if (el) el.textContent = msg;
}

// ── Park Hunter ───────────────────────────────────────────────────────────────

const PARK_AGENCY_COLORS = {
    NPS:   '#FF7043',   // deep orange
    USFS:  '#8BC34A',   // light green
    USFWS: '#26C6DA',   // cyan
    STATE: '#AB47BC',   // medium purple
};

const FEDERAL_PARK_TOTAL = 897;   // total units in federal-lands.geojson
const STATE_PARK_TOTAL   = 5895;  // total units in state-parks.geojson

let parkMap = null;
let parkMapInitialized = false;
let parkMapIsDark = true;       // tracks active basemap so unvisited park styling contrasts
let parkFedLayer = null;        // geoJSON layer refs kept for basemap-change restyling
let parkStateLayer = null;
let visitedParkIds = new Set();
let parkDiscoveries = {};   // id → { actId, actName, date }
let parkProcessedIds = new Set();
// Parks whose outline in federal-lands.geojson was corrected by hand: the
// activities already scanned are checked once more against just those parks
// (stored as `rechecked`, so it happens once). Gateway Arch's simplified
// outline was a triangle across the river in Illinois.
// The worker does the same after each sync (POLYGON_HUNTERS fixes; keep equal).
const PARK_BOUNDARY_FIXES = ['nps-gateway-arch-national-park'];
let parkRechecked = new Set();
let visitedStateParkIds = new Set();
let stateParkDiscoveries = {};
let stateParkProcessedIds = new Set();

function toggleParkMap() {
    const section = document.getElementById('park-section');
    const btn = document.getElementById('park-toggle-btn');
    if (!section) return;
    const opening = section.style.display === 'none';
    section.style.display = opening ? 'block' : 'none';
    if (btn) btn.textContent = opening ? 'Hide map' : 'Show map';
    if (opening && !parkMapInitialized) {
        initOnce('park', initParkMap);
    } else if (opening && parkMap) {
        setTimeout(() => parkMap.invalidateSize(), 50);
    }
}

async function initParkMap() {
    setParkStatus('Loading park boundaries…');
    dbg('Park Hunter: loading GeoJSON + saved data…');

    let fedGeojson, spGeojson, savedFed, savedState;
    try {
        [fedGeojson, spGeojson, savedFed, savedState] = await Promise.all([
            fetch('/data/federal-lands.geojson').then(r => r.json()),
            fetch('/data/state-parks.geojson').then(r => r.json()),
            fetch(`${WORKER_URL}/parks/all`).then(r => r.json()),
            fetch(`${WORKER_URL}/state-parks/all`).then(r => r.json()),
        ]);
    } catch (err) {
        dbg(`Park Hunter load error: ${err.message}`);
        setParkStatus('Failed to load park data.');
        return;
    }

    visitedParkIds        = new Set((savedFed.ids           || []).filter(Boolean));
    parkProcessedIds      = new Set((savedFed.processedIds  || []).filter(Boolean));
    parkDiscoveries       = savedFed.discoveries || {};
    parkRechecked         = new Set(savedFed.rechecked || []);
    visitedStateParkIds   = new Set((savedState.ids          || []).filter(Boolean));
    stateParkProcessedIds = new Set((savedState.processedIds || []).filter(Boolean));
    stateParkDiscoveries  = savedState.discoveries || {};
    // First visits picked before same-day activities were ordered by start
    // time: rebuild them with the backfills below (visited parks stay).
    if (discoveryOrderStale(savedFed))   parkDiscoveries = {};
    if (discoveryOrderStale(savedState)) stateParkDiscoveries = {};
    dbg(`Park Hunter: ${visitedParkIds.size} federal, ${visitedStateParkIds.size} state cached`);

    const fedParks   = preprocessParks(fedGeojson);
    const fedIndex   = buildSpatialIndex(fedParks);
    const stateParks = preprocessParks(spGeojson);
    const stateIndex = buildSpatialIndex(stateParks);

    // Federal: one-time backfill if visits exist but no discovery history
    const needsFedBackfill = visitedParkIds.size > 0 && Object.keys(parkDiscoveries).length === 0;
    if (needsFedBackfill) {
        dbg('Park Hunter: backfilling federal discovery history…');
        const sorted = [...currentSlim].filter(a => a.i && a.p)
            .sort(byStartTime);
        parkDiscoveries = await detectParksBackfill(sorted, fedParks, fedIndex, visitedParkIds);
        dbg(`Park Hunter backfill: ${Object.keys(parkDiscoveries).length} parks mapped`);
        await saveParksToWorker();
    }

    // Federal: detect unprocessed activities
    const fedUnprocessed = currentSlim.filter(a => a.i && a.p && !parkProcessedIds.has(a.i))
        .sort(byStartTime);
    if (fedUnprocessed.length > 0) {
        const { newIds, newDiscoveries } = await detectParksAsync(fedUnprocessed, fedParks, fedIndex, visitedParkIds);
        newIds.forEach(id => visitedParkIds.add(id));
        Object.assign(parkDiscoveries, newDiscoveries);
        fedUnprocessed.forEach(a => parkProcessedIds.add(a.i));
        dbg(`Park Hunter: +${newIds.size} federal (${visitedParkIds.size} total)`);
        await saveParksToWorker();
    }

    // Federal: re-check scanned activities against parks whose outline was fixed.
    const recheck = PARK_BOUNDARY_FIXES.filter(id => !parkRechecked.has(id));
    if (recheck.length) {
        const fixed = fedParks.filter(p => recheck.includes(p.id));
        const scanned = currentSlim.filter(a => a.i && a.p && parkProcessedIds.has(a.i)).sort(byStartTime);
        const { newIds, newDiscoveries } = await detectParksAsync(scanned, fixed, buildSpatialIndex(fixed), visitedParkIds);
        newIds.forEach(id => visitedParkIds.add(id));
        Object.assign(parkDiscoveries, newDiscoveries);
        recheck.forEach(id => parkRechecked.add(id));
        dbg(`Park Hunter: re-checked ${recheck.length} corrected outline(s), +${newIds.size}`);
        await saveParksToWorker();
    }

    // State parks: same backfill when visits exist without discovery history
    if (visitedStateParkIds.size > 0 && Object.keys(stateParkDiscoveries).length === 0) {
        dbg('Park Hunter: backfilling state park discovery history…');
        const sorted = [...currentSlim].filter(a => a.i && a.p).sort(byStartTime);
        stateParkDiscoveries = await detectParksBackfill(sorted, stateParks, stateIndex, visitedStateParkIds);
        await saveStateParkData();
    }

    // State parks: detect unprocessed activities
    const spUnprocessed = currentSlim.filter(a => a.i && a.p && !stateParkProcessedIds.has(a.i))
        .sort(byStartTime);
    if (spUnprocessed.length > 0) {
        const { newIds, newDiscoveries } = await detectParksAsync(spUnprocessed, stateParks, stateIndex, visitedStateParkIds);
        newIds.forEach(id => visitedStateParkIds.add(id));
        Object.assign(stateParkDiscoveries, newDiscoveries);
        spUnprocessed.forEach(a => stateParkProcessedIds.add(a.i));
        dbg(`Park Hunter: +${newIds.size} state parks (${visitedStateParkIds.size} total)`);
        await saveStateParkData();
    }

    parkMap = L.map('park-map', {
        tap: false,  // avoid Leaflet's synthetic-click delay, which breaks the fullscreen gesture on mobile
        fullscreenControl: true,
        fullscreenControlOptions: { position: 'topleft' },
    }).setView([38, -96], 4);

    new LocationControl().addTo(parkMap);

    setParkStatus('Loading activity routes…');
    await addPolylineOverlay(parkMap, { interactive: true });

    parkMapIsDark = true;  // setupStravaBasemaps defaults to the dark basemap; style fns read this
    parkFedLayer   = renderParkMapLayer(fedGeojson,  visitedParkIds,      parkDiscoveries);
    parkStateLayer = renderParkMapLayer(spGeojson,   visitedStateParkIds, stateParkDiscoveries);
    parkFedLayer.addTo(parkMap);
    parkStateLayer.addTo(parkMap);

    setupStravaBasemaps(parkMap, {
        overlays: {
            'Federal Lands': parkFedLayer,
            'State Parks':   parkStateLayer,
        },
        onThemeChange: (isDark) => { parkMapIsDark = isDark; restyleUnvisitedParks(); },
    });

    renderParkStats();
    renderRecentParks(fedGeojson, spGeojson);

    parkMapInitialized = true;
    setParkStatus('');
    dbg(`Park Hunter rendered: ${visitedParkIds.size} federal, ${visitedStateParkIds.size} state parks`);
}

// ── Park detection ────────────────────────────────────────────────────────────

function preprocessParks(geojson) {
    return geojson.features.map(feature => ({
        id:      feature.properties.id,
        name:    feature.properties.name,
        agency:  feature.properties.agency,
        type:    feature.properties.type,
        feature,
        bbox:    computeFeatureBbox(feature),
    }));
}

async function detectParksAsync(activities, parks, index, visitedSet) {
    const newIds = new Set();
    const newDiscoveries = {};
    for (let i = 0; i < activities.length; i++) {
        if (i % 50 === 0) {
            setParkStatus(`Detecting parks… ${i} / ${activities.length}`);
            await new Promise(r => setTimeout(r, 0));
        }
        const act = activities[i];
        const points = decodePolyline(act.p);
        for (let j = 0; j < points.length; j += 3) {
            const [lat, lng] = points[j];
            const candidates = index[`${Math.floor(lng)},${Math.floor(lat)}`];
            if (!candidates) continue;
            for (const park of candidates) {
                if (visitedSet.has(park.id) || newIds.has(park.id)) continue;
                const b = park.bbox;
                if (lng < b.minLng || lng > b.maxLng || lat < b.minLat || lat > b.maxLat) continue;
                if (pointInFeature(lat, lng, park.feature)) {
                    newIds.add(park.id);
                    newDiscoveries[park.id] = { actId: act.i, actName: act.n || 'Untitled', date: act.d || '' };
                }
            }
        }
    }
    return { newIds, newDiscoveries };
}

async function detectParksBackfill(activities, parks, index, visitedSet) {
    const discoveries = {};
    const found = new Set();
    for (let i = 0; i < activities.length; i++) {
        if (i % 50 === 0) {
            setParkStatus(`Building park discovery history… ${i} / ${activities.length}`);
            await new Promise(r => setTimeout(r, 0));
        }
        const act = activities[i];
        const points = decodePolyline(act.p);
        for (let j = 0; j < points.length; j += 3) {
            const [lat, lng] = points[j];
            const candidates = index[`${Math.floor(lng)},${Math.floor(lat)}`];
            if (!candidates) continue;
            for (const park of candidates) {
                if (found.has(park.id)) continue;
                if (!visitedSet.has(park.id)) continue;
                const b = park.bbox;
                if (lng < b.minLng || lng > b.maxLng || lat < b.minLat || lat > b.maxLat) continue;
                if (pointInFeature(lat, lng, park.feature)) {
                    found.add(park.id);
                    discoveries[park.id] = { actId: act.i, actName: act.n || 'Untitled', date: act.d || '' };
                }
            }
        }
    }
    return discoveries;
}

// ── Park rendering ─────────────────────────────────────────────────────────────

function parkFeatureStyle(feature, visitedSet) {
    const { id, agency } = feature.properties;
    const color = PARK_AGENCY_COLORS[agency] || '#FF7043';
    if (visitedSet.has(id)) {
        return { fillColor: color, fillOpacity: 0.45, color, weight: 0.8 };
    }
    return faintPolyStyle(parkMapIsDark);
}

// Re-apply unvisited styling when the basemap switches dark↔light.
function restyleUnvisitedParks() {
    if (parkFedLayer)   parkFedLayer.setStyle(f => parkFeatureStyle(f, visitedParkIds));
    if (parkStateLayer) parkStateLayer.setStyle(f => parkFeatureStyle(f, visitedStateParkIds));
}

function renderParkMapLayer(geojson, visitedSet, discoveries) {
    return L.geoJSON(geojson, {
        style: feature => parkFeatureStyle(feature, visitedSet),
        onEachFeature: (feature, layer) => {
            const { id, name, agency, type } = feature.properties;
            const visited = visitedSet.has(id);
            const color = PARK_AGENCY_COLORS[agency] || '#FF7043';
            if (visited) {
                const disc = discoveries[id];
                const discLine = disc
                    ? `<div class="activity-popup-date">First visited: ${escHtml(disc.date || '?')}<br>${escHtml(disc.actName)}</div>`
                    : '';
                layer.bindPopup(`
                    <div class="activity-popup-inner">
                        <div class="activity-popup-type" style="color:${color}">${escHtml(agency)} · ${escHtml(type)}</div>
                        <div class="activity-popup-name">${escHtml(name)}</div>
                        ${discLine}
                    </div>`, { className: 'activity-popup' });
                layer.on('mouseover', function () { this.setStyle({ fillOpacity: 0.72 }); });
                layer.on('mouseout',  function () { this.setStyle({ fillOpacity: 0.45 }); });
            } else {
                layer.bindPopup(`
                    <div class="activity-popup-inner">
                        <div class="activity-popup-type" style="color:#aaa">${escHtml(agency)} · ${escHtml(type)}</div>
                        <div class="activity-popup-name">${escHtml(name)}</div>
                        <div class="activity-popup-date" style="color:#888">Not yet visited</div>
                    </div>`, { className: 'activity-popup' });
                layer.on('mouseover', function () { this.setStyle({ fillOpacity: 0.18 }); });
                layer.on('mouseout',  function () { this.setStyle({ fillOpacity: 0.07 }); });
            }
        },
    });
}

function renderParkStats() {
    const el = document.getElementById('park-stats-bar');
    if (!el) return;

    const fedPct = ((visitedParkIds.size / FEDERAL_PARK_TOTAL) * 100).toFixed(1);
    const spPct  = ((visitedStateParkIds.size / STATE_PARK_TOTAL) * 100).toFixed(1);

    const byAgency = { NPS: 0, USFS: 0, USFWS: 0 };
    for (const id of visitedParkIds) {
        const prefix = id.split('-')[0].toUpperCase();
        if (byAgency[prefix] !== undefined) byAgency[prefix]++;
    }

    el.innerHTML = `
        <div class="county-stat-item">
            <span class="county-stat-number">${visitedParkIds.size.toLocaleString()}</span>
            <span class="county-stat-label">Federal Lands</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${fedPct}%</span>
            <span class="county-stat-label">of ${FEDERAL_PARK_TOTAL}</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number" style="color:${PARK_AGENCY_COLORS.NPS}">${byAgency.NPS}</span>
            <span class="county-stat-label">NPS Units</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number" style="color:${PARK_AGENCY_COLORS.USFS}">${byAgency.USFS}</span>
            <span class="county-stat-label">Nat'l Forests</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number" style="color:${PARK_AGENCY_COLORS.USFWS}">${byAgency.USFWS}</span>
            <span class="county-stat-label">Wildlife Refuges</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number" style="color:${PARK_AGENCY_COLORS.STATE}">${visitedStateParkIds.size.toLocaleString()}</span>
            <span class="county-stat-label">State Parks</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number" style="color:${PARK_AGENCY_COLORS.STATE}">${spPct}%</span>
            <span class="county-stat-label">of ${STATE_PARK_TOTAL}</span>
        </div>`;
}

// Federal land units are split into their own "Recently Discovered" trackers;
// everything that isn't a National Park/Forest/Monument/Seashore/Lakeshore
// (including all state parks) falls into "Other".
const PARK_CATEGORIES = {
    nationalParks:       { label: 'National Parks',                     elId: 'park-recent-national-parks' },
    nationalForests:     { label: 'National Forests',                   elId: 'park-recent-national-forests' },
    nationalMonuments:   { label: 'National Monuments',                 elId: 'park-recent-national-monuments' },
    seashoresLakeshores: { label: 'National Seashores + Lakeshores',    elId: 'park-recent-seashores-lakeshores' },
    other:               { label: 'Other',                              elId: 'park-recent-other' },
};

function parkCategory({ agency, type }) {
    if (agency === 'NPS' && type === 'National Park') return 'nationalParks';
    if (agency === 'USFS' && type === 'National Forest') return 'nationalForests';
    if (agency === 'NPS' && type === 'National Monument') return 'nationalMonuments';
    if (agency === 'NPS' && (type === 'National Seashore' || type === 'National Lakeshore')) return 'seashoresLakeshores';
    return 'other';
}

const parkSortStates = Object.fromEntries(
    Object.keys(PARK_CATEGORIES).map(cat => [cat, { col: 'date', dir: 'desc' }])
);
let parkGeoJsonRef = null;
let stateParkGeoJsonRef = null;
let parkRowsByCategory = null;

function renderRecentParks(fedGeojson, spGeojson) {
    if (fedGeojson) parkGeoJsonRef = fedGeojson;
    if (spGeojson)  stateParkGeoJsonRef = spGeojson;
    if (!parkGeoJsonRef && !stateParkGeoJsonRef) return;

    const infoById = {};
    if (parkGeoJsonRef) {
        for (const f of parkGeoJsonRef.features) {
            const { id, name, agency, type } = f.properties;
            infoById[id] = { name, agency, type };
        }
    }
    if (stateParkGeoJsonRef) {
        for (const f of stateParkGeoJsonRef.features) {
            const { id, name, agency, type } = f.properties;
            infoById[id] = { name, agency, type };
        }
    }

    const allDiscoveries = { ...parkDiscoveries, ...stateParkDiscoveries };

    parkRowsByCategory = Object.fromEntries(Object.keys(PARK_CATEGORIES).map(cat => [cat, []]));
    for (const [id, disc] of Object.entries(allDiscoveries)) {
        const info = infoById[id];
        if (!info) continue;
        parkRowsByCategory[parkCategory(info)].push({ id, disc, info });
    }

    for (const cat of Object.keys(PARK_CATEGORIES)) {
        renderParkCategoryTable(cat);
    }
}

function renderParkCategoryTable(cat) {
    const { label, elId } = PARK_CATEGORIES[cat];
    const el = document.getElementById(elId);
    if (!el || !parkRowsByCategory) return;

    const state = parkSortStates[cat];
    let rows = [...parkRowsByCategory[cat]];

    rows.sort((a, b) => {
        const dir = state.dir === 'asc' ? 1 : -1;
        switch (state.col) {
            case 'name':     return dir * a.info.name.localeCompare(b.info.name);
            case 'type':     return dir * a.info.type.localeCompare(b.info.type);
            case 'agency':   return dir * a.info.agency.localeCompare(b.info.agency);
            case 'activity': return dir * (a.disc.actName || '').localeCompare(b.disc.actName || '');
            case 'date': {
                const dateCmp = (a.disc.date || '').localeCompare(b.disc.date || '');
                if (dateCmp !== 0) return dir * dateCmp;
                return dir * ((a.disc.actId || 0) - (b.disc.actId || 0));
            }
            default: return 0;
        }
    });

    rows = rows.slice(0, 25);
    if (!rows.length) { el.innerHTML = ''; return; }

    const headers = [
        { label: 'Name',       col: 'name' },
        { label: 'Type',       col: 'type' },
        { label: 'Agency',     col: 'agency' },
        { label: 'Discovered By', col: 'activity' },
        { label: 'Date',       col: 'date' },
    ];

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label: colLabel, col }) => {
        const th = document.createElement('th');
        const isActive = state.col === col;
        th.classList.add('sortable');
        if (isActive) th.classList.add('sort-active');
        const indicator = document.createElement('span');
        indicator.className = 'sort-indicator';
        indicator.textContent = isActive ? (state.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';
        th.appendChild(document.createTextNode(colLabel));
        th.appendChild(indicator);
        th.addEventListener('click', () => {
            if (state.col === col) {
                state.dir = state.dir === 'asc' ? 'desc' : 'asc';
            } else {
                state.col = col;
                state.dir = col === 'name' || col === 'type' || col === 'agency' ? 'asc' : 'desc';
            }
            renderParkCategoryTable(cat);
        });
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const { disc, info } of rows) {
        const href = disc.actId ? `https://www.strava.com/activities/${disc.actId}` : null;
        const color = PARK_AGENCY_COLORS[info.agency] || '#FF7043';
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${escHtml(info.name)}</td>
            <td>${escHtml(info.type)}</td>
            <td style="color:${color};font-weight:600">${escHtml(info.agency)}</td>
            <td>${href
                ? `<a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(disc.actName)}</a>`
                : escHtml(disc.actName || '—')}</td>
            <td>${disc.date ? formatActivityDate(disc.date) : '—'}</td>`;
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);

    const wasOpen = el.querySelector('.collapsible-body')?.style.display !== 'none';
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`Recently Discovered — ${label} (${rows.length})`, wrapper, { collapsed: !wasOpen }));
}

async function saveParksToWorker() {
    try {
        const res = await savePost('/parks/save', {
            ids:          [...visitedParkIds],
            processedIds: [...parkProcessedIds],
            discoveries:  parkDiscoveries,
            rechecked:    [...parkRechecked],
            order:        discoveryOrderStamp(),
        });
        if (!res) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        dbg(`Park data saved: ${data.parks} parks`);
    } catch (err) {
        dbg(`Park save failed: ${err.message}`);
    }
}

async function saveStateParkData() {
    try {
        const res = await savePost('/state-parks/save', {
            ids:          [...visitedStateParkIds],
            processedIds: [...stateParkProcessedIds],
            discoveries:  stateParkDiscoveries,
            order:        discoveryOrderStamp(),
        });
        if (!res) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        dbg(`State park data saved: ${data.parks} parks`);
    } catch (err) {
        dbg(`State park save failed: ${err.message}`);
    }
}

async function resetParkData() {
    if (!confirm('Clear all park detection data from the server? This will force a full re-detection on next Park Hunter open.')) return;
    try {
        await Promise.all([
            adminPost('/parks/reset'),
            adminPost('/state-parks/reset'),
        ]);
        parkMapInitialized = false;
        visitedParkIds.clear();
        parkProcessedIds.clear();
        parkDiscoveries = {};
        // The full re-scan uses the corrected outlines already.
        parkRechecked = new Set(PARK_BOUNDARY_FIXES);
        visitedStateParkIds.clear();
        stateParkProcessedIds.clear();
        stateParkDiscoveries = {};
        dbg('Park data reset. Reopen Park Hunter to re-detect.');
    } catch (err) {
        dbg(`Park reset failed: ${err.message}`);
    }
}

function setParkStatus(msg) {
    const el = document.getElementById('park-status');
    if (el) el.textContent = msg;
}

// ── Metro Hunter ──────────────────────────────────────────────────────────────

const METRO_COLOR = '#FFC107';  // amber
const METRO_TOP_OPTIONS = [50, 100, 200];   // metros.json holds the top 200 (3 PR metros have no polygon)
const METRO_TOP_KEY = 'metro_top_n';
const METRO_TOP_DEFAULT = 100;

// How many of the ranked metros the section tracks. Only the view changes —
// detection and the saved worker state always cover all 200.
let metroTopN = (() => {
    try {
        const n = Number(localStorage.getItem(METRO_TOP_KEY));
        if (METRO_TOP_OPTIONS.includes(n)) return n;
    } catch {}
    return METRO_TOP_DEFAULT;
})();
let metroRankById = {};   // id → rank, built from the GeoJSON

let metroMap = null;
let metroMapInitialized = false;
let metroMapIsDark = true;      // tracks active basemap so unvisited metro styling contrasts
let metroGeoJsonLayer = null;   // layer ref kept for basemap-change restyling
let visitedMetroIds = new Set();
let metroDiscoveries = {};   // id → { actId, actName, date }
let metroProcessedIds = new Set();

function toggleMetroMap() {
    const section = document.getElementById('metro-section');
    const btn = document.getElementById('metro-toggle-btn');
    if (!section) return;
    const opening = section.style.display === 'none';
    section.style.display = opening ? 'block' : 'none';
    if (btn) btn.textContent = opening ? 'Hide map' : 'Show map';
    if (opening && !metroMapInitialized) {
        initOnce('metro', initMetroMap);
    } else if (opening && metroMap) {
        setTimeout(() => metroMap.invalidateSize(), 50);
    }
}

async function initMetroMap() {
    setMetroStatus('Loading metro area boundaries…');
    dbg('Metro Hunter: loading GeoJSON + saved data…');

    let geojson, saved;
    try {
        [geojson, saved] = await Promise.all([
            fetch('/data/metro-areas.geojson').then(r => r.json()),
            fetch(`${WORKER_URL}/metro-hunter/all`).then(r => r.json()),
        ]);
    } catch (err) {
        dbg(`Metro Hunter load error: ${err.message}`);
        setMetroStatus('Failed to load metro data.');
        return;
    }

    visitedMetroIds   = new Set((saved.ids          || []).filter(Boolean));
    metroProcessedIds = new Set((saved.processedIds || []).filter(Boolean));
    metroDiscoveries  = saved.discoveries || {};
    // First visits picked before same-day activities were ordered by start
    // time: rebuild them with the backfill below (visited metros stay).
    if (discoveryOrderStale(saved)) metroDiscoveries = {};
    dbg(`Metro Hunter cache: ${visitedMetroIds.size} metros, ${metroProcessedIds.size} processed activities`);

    const metros = preprocessMetros(geojson);
    const index  = buildSpatialIndex(metros);
    metroGeoJsonRef = geojson;
    metroRankById = {};
    metros.forEach(m => { metroRankById[m.id] = m.rank; });

    const needsBackfill = visitedMetroIds.size > 0 && Object.keys(metroDiscoveries).length === 0;
    if (needsBackfill) {
        dbg('Metro Hunter: backfilling discovery history…');
        const sorted = [...currentSlim].filter(a => a.i && a.p)
            .sort(byStartTime);
        metroDiscoveries = await detectMetrosBackfill(sorted, metros, index);
        dbg(`Metro Hunter backfill: ${Object.keys(metroDiscoveries).length} metros mapped`);
        await saveMetrosToWorker();
    }

    const unprocessed = currentSlim.filter(a => a.i && a.p && !metroProcessedIds.has(a.i))
        .sort(byStartTime);
    dbg(`Metro Hunter: ${unprocessed.length} new activities to process`);

    if (unprocessed.length > 0) {
        const { newIds, newDiscoveries } = await detectMetrosAsync(unprocessed, metros, index);
        newIds.forEach(id => visitedMetroIds.add(id));
        Object.assign(metroDiscoveries, newDiscoveries);
        unprocessed.forEach(a => metroProcessedIds.add(a.i));
        dbg(`Metro Hunter done: +${newIds.size} new (${visitedMetroIds.size} total)`);
        await saveMetrosToWorker();
    }

    metroMap = L.map('metro-map', {
        tap: false,  // avoid Leaflet's synthetic-click delay, which breaks the fullscreen gesture on mobile
        fullscreenControl: true,
        fullscreenControlOptions: { position: 'topleft' },
    }).setView([38, -96], 4);

    metroMapIsDark = true;  // setupStravaBasemaps defaults to the dark basemap; style fn reads this
    setupStravaBasemaps(metroMap, {
        onThemeChange: (isDark) => { metroMapIsDark = isDark; restyleUnvisitedMetros(); },
    });
    new LocationControl().addTo(metroMap);

    setMetroStatus('Loading activity routes…');
    await addPolylineOverlay(metroMap, { interactive: true });

    renderMetroTopSwitch();
    renderMetroMap(geojson);
    renderMetroStats();
    renderMetroComparison();
    renderRecentMetros(geojson);

    metroMapInitialized = true;
    setMetroStatus('');
    dbg(`Metro Hunter rendered: ${visitedMetroIds.size} visited`);
}

// ── Metro detection ───────────────────────────────────────────────────────────

function preprocessMetros(geojson) {
    return geojson.features.map(feature => ({
        id:      feature.properties.id,
        name:    feature.properties.name,
        rank:    feature.properties.rank,
        state:   feature.properties.state,
        feature,
        bbox:    computeFeatureBbox(feature),
    }));
}

async function detectMetrosAsync(activities, metros, index) {
    const newIds = new Set();
    const newDiscoveries = {};
    for (let i = 0; i < activities.length; i++) {
        if (i % 50 === 0) {
            setMetroStatus(`Detecting metros… ${i} / ${activities.length}`);
            await new Promise(r => setTimeout(r, 0));
        }
        const act = activities[i];
        const points = decodePolyline(act.p);
        for (let j = 0; j < points.length; j += 3) {
            const [lat, lng] = points[j];
            const candidates = index[`${Math.floor(lng)},${Math.floor(lat)}`];
            if (!candidates) continue;
            for (const metro of candidates) {
                if (visitedMetroIds.has(metro.id) || newIds.has(metro.id)) continue;
                const b = metro.bbox;
                if (lng < b.minLng || lng > b.maxLng || lat < b.minLat || lat > b.maxLat) continue;
                if (pointInFeature(lat, lng, metro.feature)) {
                    newIds.add(metro.id);
                    newDiscoveries[metro.id] = { actId: act.i, actName: act.n || 'Untitled', date: act.d || '' };
                }
            }
        }
    }
    return { newIds, newDiscoveries };
}

async function detectMetrosBackfill(activities, metros, index) {
    const discoveries = {};
    const found = new Set();
    for (let i = 0; i < activities.length; i++) {
        if (i % 50 === 0) {
            setMetroStatus(`Building metro discovery history… ${i} / ${activities.length}`);
            await new Promise(r => setTimeout(r, 0));
        }
        const act = activities[i];
        const points = decodePolyline(act.p);
        for (let j = 0; j < points.length; j += 3) {
            const [lat, lng] = points[j];
            const candidates = index[`${Math.floor(lng)},${Math.floor(lat)}`];
            if (!candidates) continue;
            for (const metro of candidates) {
                if (found.has(metro.id)) continue;
                if (!visitedMetroIds.has(metro.id)) continue;
                const b = metro.bbox;
                if (lng < b.minLng || lng > b.maxLng || lat < b.minLat || lat > b.maxLat) continue;
                if (pointInFeature(lat, lng, metro.feature)) {
                    found.add(metro.id);
                    discoveries[metro.id] = { actId: act.i, actName: act.n || 'Untitled', date: act.d || '' };
                }
            }
        }
    }
    return discoveries;
}

// ── Metro rendering ───────────────────────────────────────────────────────────

function metroFeatureStyle(feature) {
    const visited = visitedMetroIds.has(feature.properties.id);
    if (visited) {
        return { fillColor: METRO_COLOR, fillOpacity: 0.35, color: METRO_COLOR, weight: 0.8 };
    }
    return faintPolyStyle(metroMapIsDark);
}

// Re-apply unvisited styling when the basemap switches dark↔light.
function restyleUnvisitedMetros() {
    if (metroGeoJsonLayer) metroGeoJsonLayer.setStyle(metroFeatureStyle);
}

// Visited metros that fall inside the selected top N.
function metroVisitedInTop() {
    let n = 0;
    for (const id of visitedMetroIds) if (metroRankById[id] <= metroTopN) n++;
    return n;
}

function renderMetroTopSwitch() {
    const el = document.getElementById('metro-top-switch');
    if (!el) return;
    const pills = METRO_TOP_OPTIONS.map(n =>
        `<button class="filter-pill${n === metroTopN ? ' active' : ''}" onclick="setMetroTopN(${n})">Top ${n}</button>`
    ).join('');
    el.innerHTML = `<div class="filter-pills">${pills}</div>`;
}

function setMetroTopN(n) {
    if (!METRO_TOP_OPTIONS.includes(n) || n === metroTopN) return;
    metroTopN = n;
    try { localStorage.setItem(METRO_TOP_KEY, String(n)); } catch {}
    renderMetroTopSwitch();
    if (!metroMapInitialized) return;
    if (metroGeoJsonLayer) metroMap.removeLayer(metroGeoJsonLayer);
    renderMetroMap(metroGeoJsonRef);
    renderMetroStats();
    renderMetroComparisonBody();
    renderRecentMetros();
}

function renderMetroMap(geojson) {
    metroGeoJsonLayer = L.geoJSON(geojson, {
        filter: feature => feature.properties.rank <= metroTopN,
        style: metroFeatureStyle,
        onEachFeature: (feature, layer) => {
            const { id, rank, name, census_name, state, population } = feature.properties;
            const visited = visitedMetroIds.has(id);
            const popStr = population
                ? `<div class="activity-popup-date">Pop: ${Number(population).toLocaleString()}</div>`
                : '';
            if (visited) {
                const disc = metroDiscoveries[id];
                const discLine = disc
                    ? `<div class="activity-popup-date">First visited: ${escHtml(disc.date || '?')}<br>${escHtml(disc.actName)}</div>`
                    : '';
                layer.bindPopup(`
                    <div class="activity-popup-inner">
                        <div class="activity-popup-type" style="color:${METRO_COLOR}">#${escHtml(rank)} · ${escHtml(state)}</div>
                        <div class="activity-popup-name">${escHtml(name)}</div>
                        <div class="activity-popup-date">${escHtml(census_name)}</div>
                        ${popStr}${discLine}
                    </div>`, { className: 'activity-popup' });
                layer.on('mouseover', function () { this.setStyle({ fillOpacity: 0.6 }); });
                layer.on('mouseout',  function () { this.setStyle({ fillOpacity: 0.35 }); });
            } else {
                layer.bindPopup(`
                    <div class="activity-popup-inner">
                        <div class="activity-popup-type" style="color:#aaa">#${escHtml(rank)} · ${escHtml(state)}</div>
                        <div class="activity-popup-name">${escHtml(name)}</div>
                        <div class="activity-popup-date">${escHtml(census_name)}</div>
                        ${popStr}
                        <div class="activity-popup-date" style="color:#888">Not yet visited</div>
                    </div>`, { className: 'activity-popup' });
                layer.on('mouseover', function () { this.setStyle({ fillOpacity: 0.18 }); });
                layer.on('mouseout',  function () { this.setStyle({ fillOpacity: 0.07 }); });
            }
        },
    }).addTo(metroMap);
}

function renderMetroStats() {
    const el = document.getElementById('metro-stats-bar');
    if (!el) return;
    const visited = metroVisitedInTop();
    const pct = ((visited / metroTopN) * 100).toFixed(1);
    el.innerHTML = `
        <div class="county-stat-item">
            <span class="county-stat-number">${visited.toLocaleString()}</span>
            <span class="county-stat-label">Metros Visited</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${metroTopN.toLocaleString()}</span>
            <span class="county-stat-label">Top US Metros</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${pct}%</span>
            <span class="county-stat-label">Complete</span>
        </div>`;
}

const metroSortState = { col: 'date', dir: 'desc' };
let metroGeoJsonRef = null;

function renderRecentMetros(geojson) {
    const el = document.getElementById('metro-recent-table');
    if (!el) return;
    if (geojson) metroGeoJsonRef = geojson;
    if (!metroGeoJsonRef) return;

    const infoById = {};
    for (const f of metroGeoJsonRef.features) {
        const { id, rank, name, state } = f.properties;
        infoById[id] = { rank, name, state };
    }

    let rows = Object.entries(metroDiscoveries)
        .filter(([id]) => infoById[id] && infoById[id].rank <= metroTopN)
        .map(([id, disc]) => ({ id, disc, info: infoById[id] }));

    rows.sort((a, b) => {
        const dir = metroSortState.dir === 'asc' ? 1 : -1;
        switch (metroSortState.col) {
            case 'rank':     return dir * (a.info.rank - b.info.rank);
            case 'name':     return dir * a.info.name.localeCompare(b.info.name);
            case 'state':    return dir * a.info.state.localeCompare(b.info.state);
            case 'activity': return dir * (a.disc.actName || '').localeCompare(b.disc.actName || '');
            case 'date': {
                const dateCmp = (a.disc.date || '').localeCompare(b.disc.date || '');
                if (dateCmp !== 0) return dir * dateCmp;
                return dir * ((a.disc.actId || 0) - (b.disc.actId || 0));
            }
            default: return 0;
        }
    });

    rows = rows.slice(0, 25);
    if (!rows.length) { el.innerHTML = ''; return; }

    const headers = [
        { label: 'Rank',         col: 'rank' },
        { label: 'Metro',        col: 'name' },
        { label: 'State',        col: 'state' },
        { label: 'Discovered By', col: 'activity' },
        { label: 'Date',         col: 'date' },
    ];

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label, col }) => {
        const th = document.createElement('th');
        const isActive = metroSortState.col === col;
        th.classList.add('sortable');
        if (isActive) th.classList.add('sort-active');
        const indicator = document.createElement('span');
        indicator.className = 'sort-indicator';
        indicator.textContent = isActive ? (metroSortState.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';
        th.appendChild(document.createTextNode(label));
        th.appendChild(indicator);
        th.addEventListener('click', () => {
            if (metroSortState.col === col) {
                metroSortState.dir = metroSortState.dir === 'asc' ? 'desc' : 'asc';
            } else {
                metroSortState.col = col;
                metroSortState.dir = (col === 'name' || col === 'state') ? 'asc' : 'desc';
            }
            renderRecentMetros();
        });
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const { disc, info } of rows) {
        const href = disc.actId ? `https://www.strava.com/activities/${disc.actId}` : null;
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td style="color:${METRO_COLOR};font-weight:600">#${escHtml(info.rank)}</td>
            <td>${escHtml(info.name)}</td>
            <td>${escHtml(info.state)}</td>
            <td>${href
                ? `<a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(disc.actName)}</a>`
                : escHtml(disc.actName || '—')}</td>
            <td>${disc.date ? formatActivityDate(disc.date) : '—'}</td>`;
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);

    const wasOpen = el.querySelector('.collapsible-body')?.style.display !== 'none';
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`Recently Discovered (${rows.length})`, wrapper, { collapsed: !wasOpen }));
}

// ── Metro comparison dashboard ────────────────────────────────────────────────

function metroIdFromEntry(m) {
    let slug = m.name.toLowerCase();
    for (const ch of [' ', '/', ',', "'", '.', '(', ')', '\\']) {
        slug = slug.split(ch).join('-');
    }
    while (slug.includes('--')) slug = slug.replace(/--/g, '-');
    return `metro-${slug.replace(/^-+|-+$/g, '')}-${m.state.toLowerCase()}`;
}

let metroComparisonDataCache = null;
const metroComparisonSortState = {
    preStrava:  { col: 'rank', dir: 'asc' },
    stravaOnly: { col: 'rank', dir: 'asc' },
};

async function renderMetroComparison() {
    const el = document.getElementById('metro-comparison');
    if (!el) return;

    try {
        metroComparisonDataCache = await fetch(`${WORKER_URL}/travel/metros`).then(r => r.json());
    } catch {
        return;
    }

    renderMetroComparisonBody();
}

function renderMetroComparisonBody() {
    const el = document.getElementById('metro-comparison');
    const metrosData = metroComparisonDataCache;
    if (!el || !metrosData) return;

    const topData         = metrosData.filter(m => m.rank <= metroTopN);
    const manuallyVisited = topData.filter(m => m.visited);

    const preStrava  = manuallyVisited.filter(m => !visitedMetroIds.has(metroIdFromEntry(m)));
    const stravaOnly = topData.filter(m => !m.visited && visitedMetroIds.has(metroIdFromEntry(m)));
    const confirmed  = manuallyVisited.filter(m => visitedMetroIds.has(metroIdFromEntry(m)));

    const contentEl = document.createElement('div');

    const stats = document.createElement('div');
    stats.className = 'county-stats-bar';
    stats.style.marginBottom = '16px';
    stats.innerHTML = `
        <div class="county-stat-item">
            <span class="county-stat-number">${manuallyVisited.length}</span>
            <span class="county-stat-label">Manually Marked</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${metroVisitedInTop()}</span>
            <span class="county-stat-label">Strava Detected</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number" style="color:#4CAF50">${confirmed.length}</span>
            <span class="county-stat-label">Confirmed (Both)</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number" style="color:#FF9800">${preStrava.length}</span>
            <span class="county-stat-label">Pre-Strava Only</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number" style="color:${METRO_COLOR}">${stravaOnly.length}</span>
            <span class="county-stat-label">Strava Only</span>
        </div>`;
    contentEl.appendChild(stats);

    if (preStrava.length) {
        const h = document.createElement('h4');
        h.textContent = `Pre-Strava Visits (${preStrava.length}) — manually marked but no recorded activity`;
        h.style.cssText = 'margin:16px 0 8px;color:#FF9800';
        contentEl.appendChild(h);
        const w = document.createElement('div');
        w.className = 'table-scroll-wrapper';
        w.appendChild(buildMetroComparisonTable(preStrava, '#FF9800', metroComparisonSortState.preStrava, renderMetroComparisonBody));
        contentEl.appendChild(w);
        initScrollHint(w);
    }

    if (stravaOnly.length) {
        const h = document.createElement('h4');
        h.textContent = `Strava-Only Detections (${stravaOnly.length}) — activity detected but not manually marked`;
        h.style.cssText = `margin:16px 0 8px;color:${METRO_COLOR}`;
        contentEl.appendChild(h);
        const w = document.createElement('div');
        w.className = 'table-scroll-wrapper';
        w.appendChild(buildMetroComparisonTable(stravaOnly, METRO_COLOR, metroComparisonSortState.stravaOnly, renderMetroComparisonBody));
        contentEl.appendChild(w);
        initScrollHint(w);
    }

    const wasOpen = el.querySelector('.collapsible-body')?.style.display !== 'none';
    el.innerHTML = '';
    el.appendChild(makeCollapsible('Comparison Dashboard', contentEl, { collapsed: !wasOpen }));
}

function buildMetroComparisonTable(metros, rankColor, state, onSort) {
    const rows = [...metros];
    rows.sort((a, b) => {
        const dir = state.dir === 'asc' ? 1 : -1;
        switch (state.col) {
            case 'rank': return dir * (a.rank - b.rank);
            case 'metro': return dir * a.name.localeCompare(b.name);
            case 'state': return dir * a.state.localeCompare(b.state);
            case 'fullName': return dir * a.metro_name.localeCompare(b.metro_name);
            default: return 0;
        }
    });

    const headers = [
        { label: 'Rank', col: 'rank' },
        { label: 'Metro', col: 'metro' },
        { label: 'State', col: 'state' },
        { label: 'Full Name', col: 'fullName' },
    ];

    const table = document.createElement('table');
    table.className = 'travel-table';
    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label, col }) => {
        const th = document.createElement('th');
        const isActive = state.col === col;
        th.classList.add('sortable');
        if (isActive) th.classList.add('sort-active');

        const indicator = document.createElement('span');
        indicator.className = 'sort-indicator';
        indicator.textContent = isActive ? (state.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';

        th.appendChild(document.createTextNode(label));
        th.appendChild(indicator);
        th.addEventListener('click', () => {
            if (state.col === col) {
                state.dir = state.dir === 'asc' ? 'desc' : 'asc';
            } else {
                state.col = col;
                state.dir = col === 'rank' ? 'asc' : 'desc';
            }
            onSort();
        });
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    rows.forEach(m => {
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td style="color:${rankColor};font-weight:600">#${escHtml(m.rank)}</td>
            <td>${escHtml(m.name)}</td>
            <td>${escHtml(m.state)}</td>
            <td>${escHtml(m.metro_name)}</td>`;
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    return table;
}

async function saveMetrosToWorker() {
    try {
        const res = await savePost('/metro-hunter/save', {
            ids:          [...visitedMetroIds],
            processedIds: [...metroProcessedIds],
            discoveries:  metroDiscoveries,
            order:        discoveryOrderStamp(),
        });
        if (!res) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        dbg(`Metro data saved: ${data.metros} metros`);
    } catch (err) {
        dbg(`Metro save failed: ${err.message}`);
    }
}

async function resetMetroData() {
    if (!confirm('Clear all metro detection data from the server? This will force a full re-detection on next Metro Hunter open.')) return;
    try {
        await adminPost('/metro-hunter/reset');
        metroMapInitialized = false;
        visitedMetroIds.clear();
        metroProcessedIds.clear();
        metroDiscoveries = {};
        dbg('Metro data reset. Reopen Metro Hunter to re-detect.');
    } catch (err) {
        dbg(`Metro reset failed: ${err.message}`);
    }
}

function setMetroStatus(msg) {
    const el = document.getElementById('metro-status');
    if (el) el.textContent = msg;
}

// ── Ecoregion Hunter ──────────────────────────────────────────────────────────
//
// EPA ecoregions reached by any activity: Level IV in the lower 48, Level III
// in Alaska (the EPA has no Level IV there; Hawaii has no data at all). A
// Level IV is the unit of discovery; Level III progress is derived from it
// (every Level IV code starts with its Level III code: "21a" → "21"). Each
// Alaska region is its own single "Level IV" (code = its Level III code,
// L3_ONLY: true; see scripts/build-ak-ecoregions.py), so it counts in both
// tallies with no special cases. Boundaries are the same TopoJSON as
// us-ecoregions.html plus data/ak-ecoregions.geojson, fetched with the
// TopoJSON decoder and the shared ecoregion colours (js/eco-colors.js) on
// first open.
//
// Detection walks every route point, filling gaps longer than ECO_STEP_DEG so
// narrow regions between two summary-polyline points still count, rounds each
// point to ~100 m and locates every distinct cell once. Activities go
// oldest-first, so the first activity to reach a region is its discovery.

const ECO_TOPOJSON_URL = '/data/us-ecoregions.topojson';
const ECO_AK_URL       = '/data/ak-ecoregions.geojson';
const ECO_TOPOJSON_LIB = 'https://cdnjs.cloudflare.com/ajax/libs/topojson/3.0.2/topojson.min.js';
// Same hash as the <script> tag for this file in us-ecoregions.html.
const ECO_TOPOJSON_SRI = 'sha384-9dCJK6nh7skY14HrcvlLYlFga9/MehJjL9ONWRflmiXNRuf8p2jiF4Y5PR881PTq';
const ECO_COLORS_JS    = '/js/eco-colors.js';
// Bump when detection changes: a saved blob from another version is discarded
// and every activity is scanned again. v2 records patches (see ecoPatchFirst).
// worker.js has the same constant and a port of this detection (detectEcoregions,
// run after every sync): change both together.
const ECO_DETECT_VERSION = 2;
const ECO_CELL_PER_DEG = 1000;  // points rounded to 0.001° (~100 m) before lookup
// Numeric cell key = (lat + 90°) row × ECO_CELL_ROW + (lng + 360°) column. The
// column offset is a full 360° because shifted Aleutian longitudes go below
// -180° (see ECO_BOUNDS); the row width covers lng -360°…+360°.
const ECO_CELL_ROW = 720001;
const ECO_STEP_DEG = 0.002;     // fill gaps between route points every ~200 m
const ECO_MAX_GAP_DEG = 1;      // …but not across GPS jumps this long
// Areas with ecoregion data, [south, west, north, east]. The western
// Aleutians cross the antimeridian, so the Alaska file writes them as
// lng - 360 (Attu ≈ -187°) and route points east of 170°E are shifted to
// match before lookup.
const ECO_BOUNDS = [
    [24, -125.5, 50, -66.5],   // lower 48
    [51, -188, 72, -129.5],    // Alaska
];
const ECO_GOLD = '#FFD700';

let ecoMap = null;
let ecoMapInitialized = false;
let ecoMapIsDark = true;
let ecoGeoJsonLayer = null;
let ecoFocusLayer = null;
// One feature per patch: a single polygon of a region. Many regions are split
// into separate pieces (58j Upper Montane/Alpine Zone is 84 summit areas), so
// a region counts as visited once any piece is, but the map only fills the
// pieces a route actually entered. A patch's id is its index here, which is
// stable while the boundary files are unchanged (the saved blob records
// patchCount and is discarded if it no longer matches).
let ecoFeatures = [];
let ecoL4Info = {};              // L4 code → { code, name, l3, l3Only }
let ecoTotals = { l4: 0, l3: 0, biomes: 0, patches: 0 };  // counted from the loaded boundaries
let ecoL3Info = {};              // L3 code → { code, name, biome, l4s: [L4 codes] }
let visitedEcoCodes = new Set();
let ecoDiscoveries = {};         // L4 code → { actId, actName, date }
let ecoPatchFirst = new Map();   // patch id → id of the first activity that entered it
let ecoProcessedIds = new Set();
const ecoExpandedL3 = new Set(); // Level III rows opened in the progress table

// Inject a <script> once and resolve when it has run. `integrity` (an SRI
// hash) is for exact-version third-party files.
const scriptLoads = {};
function loadScriptOnce(src, integrity = '') {
    if (!scriptLoads[src]) {
        scriptLoads[src] = new Promise((resolve, reject) => {
            const s = document.createElement('script');
            if (integrity) {
                s.integrity = integrity;
                s.crossOrigin = 'anonymous';
            }
            s.src = src;
            s.onload = resolve;
            s.onerror = () => { delete scriptLoads[src]; reject(new Error(`Failed to load ${src}`)); };
            document.head.appendChild(s);
        });
    }
    return scriptLoads[src];
}

function escapeEcoHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// "NORTH AMERICAN DESERTS" → "North American Deserts"
function ecoTitleCase(s) {
    return String(s || '').toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase());
}

function ecoL3Of(l4Code) {
    const m = /^\d+/.exec(String(l4Code || ''));
    return m ? m[0] : '';
}

function toggleEcoregionMap() {
    const section = document.getElementById('ecoregion-section');
    const btn = document.getElementById('ecoregion-toggle-btn');
    if (!section) return;
    const opening = section.style.display === 'none';
    section.style.display = opening ? 'block' : 'none';
    if (btn) btn.textContent = opening ? 'Hide map' : 'Show map';
    if (opening && !ecoMapInitialized) {
        initEcoregionMap();
    } else if (opening && ecoMap) {
        setTimeout(() => ecoMap.invalidateSize(), 50);
    }
}

async function initEcoregionMap() {
    // Flag up front so a quick hide/show while loading doesn't start a second run.
    ecoMapInitialized = true;
    setEcoStatus('Loading ecoregion boundaries…');
    dbg('Ecoregion Hunter: loading TopoJSON + saved data…');

    const fetchJson = url => fetch(url).then(r => {
        if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
        return r.json();
    });
    let topo, alaska, saved;
    try {
        [topo, alaska, saved] = await Promise.all([
            fetchJson(ECO_TOPOJSON_URL),
            fetchJson(ECO_AK_URL),
            // A worker without the endpoints yet (or offline) just means no saved
            // progress: detect from scratch and let the save fail quietly.
            fetch(`${WORKER_URL}/ecoregions/all`).then(r => (r.ok ? r.json() : null)).catch(() => null),
            loadScriptOnce(ECO_TOPOJSON_LIB, ECO_TOPOJSON_SRI),
            loadScriptOnce(ECO_COLORS_JS),
        ]);
    } catch (err) {
        dbg(`Ecoregion Hunter load error: ${err.message}`);
        setEcoStatus('Failed to load ecoregion data.');
        ecoMapInitialized = false;
        return;
    }

    const objKey = Object.keys(topo.objects)[0];
    const geojson = topojson.feature(topo, topo.objects[objKey]);
    // A handful of features in the EPA file have no geometry; their codes all
    // have other polygons, so dropping them loses nothing.
    ecoFeatures = splitEcoPatches(geojson.features.filter(f => f.geometry).concat(alaska.features || []));
    geojson.features = ecoFeatures;
    buildEcoInfo(ecoFeatures);

    if (saved && saved.v === ECO_DETECT_VERSION && saved.patchCount === ecoFeatures.length
        && !discoveryOrderStale(saved)) {
        visitedEcoCodes = new Set((saved.codes || []).filter(c => ecoL4Info[c]));
        ecoProcessedIds = new Set((saved.processedIds || []).filter(Boolean));
        ecoDiscoveries  = saved.discoveries || {};
        ecoPatchFirst   = new Map(Object.entries(saved.patches || {})
            .map(([id, actId]) => [Number(id), actId])
            .filter(([id]) => Number.isInteger(id) && id >= 0 && id < ecoFeatures.length));
    } else {
        if (saved && (saved.codes || []).length) dbg('Ecoregion Hunter: saved data is from another detection version or boundary set — rescanning');
        visitedEcoCodes = new Set();
        ecoProcessedIds = new Set();
        ecoDiscoveries  = {};
        ecoPatchFirst   = new Map();
    }
    dbg(`Ecoregion cache: ${visitedEcoCodes.size} Level IV, ${ecoPatchFirst.size} patches, ${ecoProcessedIds.size} processed activities`);

    const unprocessed = currentSlim.filter(a => a.i && a.p && !ecoProcessedIds.has(a.i))
        .sort(byStartTime);
    dbg(`Ecoregion detection: ${unprocessed.length} new activities to process`);

    if (unprocessed.length > 0) {
        const polys = preprocessEcoregions(ecoFeatures);
        const index = buildSpatialIndex(polys);
        const { newCodes, newDiscoveries, newPatches } = await detectEcoregionsAsync(unprocessed, index);
        newCodes.forEach(c => visitedEcoCodes.add(c));
        Object.assign(ecoDiscoveries, newDiscoveries);
        newPatches.forEach((actId, id) => ecoPatchFirst.set(id, actId));
        unprocessed.forEach(a => ecoProcessedIds.add(a.i));
        dbg(`Ecoregion detection done: +${newCodes.size} new (${visitedEcoCodes.size} total), +${newPatches.size} patches (${ecoPatchFirst.size} total)`);
        await saveEcoregionsToWorker();
    }

    ecoMap = L.map('ecoregion-map', {
        tap: false,  // avoid Leaflet's synthetic-click delay, which breaks the fullscreen gesture on mobile
        fullscreenControl: true,
        fullscreenControlOptions: { position: 'topleft' },
    }).setView([38.5, -96], 4);

    ecoMapIsDark = true;  // setupStravaBasemaps defaults to the dark basemap
    setupStravaBasemaps(ecoMap, {
        onThemeChange: (isDark) => { ecoMapIsDark = isDark; restyleEcoregions(); },
    });
    new LocationControl().addTo(ecoMap);

    // Polygons and routes share one canvas: with two, the top canvas takes
    // every click and the other layer's popups never open. Polygons go in
    // first so routes draw (and hit-test) on top of them. Half a screen of
    // padding keeps the ~5,800 polygons drawn while dragging (Leaflet's
    // default 10% leaves the leading edge blank).
    const renderer = routeRenderer({ padding: 0.5 });
    renderEcoregionMap(geojson, renderer);
    setEcoStatus('Loading activity routes…');
    await addPolylineOverlay(ecoMap, { interactive: true, renderer });

    renderEcoregionStats();
    renderEcoregionLegend();
    renderEcoL3Progress();
    renderRecentEcoregions();

    setEcoStatus('');
    dbg(`Ecoregion map rendered: ${visitedEcoCodes.size} visited`);
}

// One single-polygon feature per patch (the Alaska file has MultiPolygons),
// each with its patch id as the GeoJSON feature id.
function splitEcoPatches(features) {
    const patches = [];
    for (const f of features) {
        const g = f.geometry;
        const parts = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
        for (const rings of parts) {
            if (!rings.length) continue;
            patches.push({ type: 'Feature', id: patches.length, properties: f.properties, geometry: { type: 'Polygon', coordinates: rings } });
        }
    }
    return patches;
}

function buildEcoInfo(features) {
    ecoL4Info = {};
    ecoL3Info = {};
    for (const f of features) {
        const p = f.properties;
        if (!ecoL4Info[p.US_L4CODE]) {
            ecoL4Info[p.US_L4CODE] = { code: p.US_L4CODE, name: p.US_L4NAME, l3: p.US_L3CODE, l3Only: !!p.L3_ONLY, patches: 0 };
        }
        ecoL4Info[p.US_L4CODE].patches++;
        let l3 = ecoL3Info[p.US_L3CODE];
        if (!l3) {
            l3 = ecoL3Info[p.US_L3CODE] = { code: p.US_L3CODE, name: p.US_L3NAME, biome: ecoTitleCase(p.NA_L1NAME), alaska: !!p.L3_ONLY, l4s: [] };
        }
        if (!l3.l4s.includes(p.US_L4CODE)) l3.l4s.push(p.US_L4CODE);
    }
    for (const l3 of Object.values(ecoL3Info)) {
        l3.l4s.sort((a, b) => ecoL4Index(a) - ecoL4Index(b));
    }
    ecoTotals = {
        l4: Object.keys(ecoL4Info).length,
        l3: Object.keys(ecoL3Info).length,
        biomes: new Set(Object.values(ecoL3Info).map(l3 => l3.biome)).size,
        patches: features.length,
    };
}

// A region's map / swatch colour: its Level IV shade, or for an Alaska region
// (no Level IV) its Level III colour.
function ecoRegionColor(code) {
    const info = ecoL4Info[code];
    if (!info) return ecoL3Color(ecoL3Of(code));
    return info.l3Only ? ecoL3Color(info.l3) : ecoL4Color(code, info.l3);
}

// Visited Level IVs grouped by Level III.
function ecoVisitedByL3() {
    const byL3 = {};
    for (const code of visitedEcoCodes) {
        const l3 = ecoL3Of(code);
        byL3[l3] = (byL3[l3] || 0) + 1;
    }
    return byL3;
}

function ecoCompletedL3() {
    const byL3 = ecoVisitedByL3();
    return new Set(Object.keys(byL3).filter(l3 => ecoL3Info[l3] && byL3[l3] >= ecoL3Info[l3].l4s.length));
}

// ── Ecoregion detection ───────────────────────────────────────────────────────

// One lookup entry per patch (outer ring + holes) with its own bbox.
function preprocessEcoregions(patches) {
    return patches.map(f => {
        const rings = f.geometry.coordinates;
        let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
        for (const [lng, lat] of rings[0]) {
            if (lng < minLng) minLng = lng;
            if (lng > maxLng) maxLng = lng;
            if (lat < minLat) minLat = lat;
            if (lat > maxLat) maxLat = lat;
        }
        return { code: f.properties.US_L4CODE, patch: f.id, rings, bbox: { minLng, maxLng, minLat, maxLat } };
    });
}

// Point in an ecoregion polygon part, respecting holes (regions often sit
// inside one another).
function ecoPolyContains(poly, lat, lng) {
    const b = poly.bbox;
    if (lng < b.minLng || lng > b.maxLng || lat < b.minLat || lat > b.maxLat) return false;
    if (!pointInRing(lat, lng, poly.rings[0])) return false;
    for (let k = 1; k < poly.rings.length; k++) {
        if (pointInRing(lat, lng, poly.rings[k])) return false;
    }
    return true;
}

async function detectEcoregionsAsync(activities, index) {
    // Distinct ~100 m cells → index of the first (oldest) activity reaching it.
    // Map keeps insertion order, so cells come back oldest-activity-first.
    const firstAct = new Map();
    const addCell = (lat, lng, ai) => {
        // Skip points outside the areas with ecoregion data
        if (!ECO_BOUNDS.some(([s, w, n, e]) => lat >= s && lat <= n && lng >= w && lng <= e)) return;
        const key = (Math.round(lat * ECO_CELL_PER_DEG) + 90 * ECO_CELL_PER_DEG) * ECO_CELL_ROW
                  + (Math.round(lng * ECO_CELL_PER_DEG) + 360 * ECO_CELL_PER_DEG);
        if (!firstAct.has(key)) firstAct.set(key, ai);
    };

    for (let ai = 0; ai < activities.length; ai++) {
        if (ai % 50 === 0) {
            setEcoStatus(`Reading routes… ${ai} / ${activities.length}`);
            await new Promise(r => setTimeout(r, 0));
        }
        const points = decodePolyline(activities[ai].p);
        let prevLat = null, prevLng = null;
        for (const [lat, rawLng] of points) {
            const lng = rawLng > 170 ? rawLng - 360 : rawLng;  // western Aleutians (see ECO_BOUNDS)
            if (prevLat !== null) {
                const dLat = lat - prevLat, dLng = lng - prevLng;
                const span = Math.max(Math.abs(dLat), Math.abs(dLng));
                if (span > ECO_STEP_DEG && span < ECO_MAX_GAP_DEG) {
                    const steps = Math.ceil(span / ECO_STEP_DEG);
                    for (let s = 1; s < steps; s++) addCell(prevLat + dLat * s / steps, prevLng + dLng * s / steps, ai);
                }
            }
            addCell(lat, lng, ai);
            prevLat = lat;
            prevLng = lng;
        }
    }

    const newCodes = new Set();
    const newDiscoveries = {};
    const newPatches = new Map();  // patch id → first activity id
    let last = null;  // consecutive cells are usually in the same region — test it first
    let n = 0;
    for (const [key, ai] of firstAct) {
        if (++n % 20000 === 0) {
            setEcoStatus(`Locating ecoregions… ${Math.round((n / firstAct.size) * 100)}%`);
            await new Promise(r => setTimeout(r, 0));
        }
        const lat = (Math.floor(key / ECO_CELL_ROW) - 90 * ECO_CELL_PER_DEG) / ECO_CELL_PER_DEG;
        const lng = ((key % ECO_CELL_ROW) - 360 * ECO_CELL_PER_DEG) / ECO_CELL_PER_DEG;
        let hit = null;
        if (last && ecoPolyContains(last, lat, lng)) {
            hit = last;
        } else {
            const candidates = index[`${Math.floor(lng)},${Math.floor(lat)}`];
            if (candidates) hit = candidates.find(p => ecoPolyContains(p, lat, lng)) || null;
        }
        if (!hit) continue;
        last = hit;
        const act = activities[ai];
        if (!ecoPatchFirst.has(hit.patch) && !newPatches.has(hit.patch)) newPatches.set(hit.patch, act.i);
        if (visitedEcoCodes.has(hit.code) || newCodes.has(hit.code)) continue;
        newCodes.add(hit.code);
        newDiscoveries[hit.code] = { actId: act.i, actName: act.n || 'Untitled', date: act.d || '' };
    }
    return { newCodes, newDiscoveries, newPatches };
}

// ── Ecoregion rendering ───────────────────────────────────────────────────────

// Patches you've been in are filled; other patches of a region you've reached
// elsewhere get a dashed outline in the region's colour; untouched regions
// stay faint.
function ecoFeatureStyle(feature, completedL3) {
    const p = feature.properties;
    if (!visitedEcoCodes.has(p.US_L4CODE)) return faintPolyStyle(ecoMapIsDark);
    const fill = ecoRegionColor(p.US_L4CODE);
    if (!ecoPatchFirst.has(feature.id)) {
        return { fillColor: fill, fillOpacity: 0.08, color: fill, weight: 1, opacity: 0.9, dashArray: '3 3' };
    }
    return completedL3.has(p.US_L3CODE)
        ? { fillColor: fill, fillOpacity: 0.7, color: ECO_GOLD, weight: 1.2, opacity: 0.9 }
        : { fillColor: fill, fillOpacity: 0.6, color: fill, weight: 0.6, opacity: 0.9 };
}

function restyleEcoregions() {
    if (!ecoGeoJsonLayer) return;
    const completedL3 = ecoCompletedL3();
    ecoGeoJsonLayer.setStyle(f => ecoFeatureStyle(f, completedL3));
}

// Activity id → slim activity, rebuilt when the activity list is replaced.
let ecoActIndex = { src: null, byId: new Map() };
function ecoActivity(actId) {
    if (ecoActIndex.src !== currentSlim) {
        ecoActIndex = { src: currentSlim, byId: new Map(currentSlim.map(a => [a.i, a])) };
    }
    return ecoActIndex.byId.get(actId) || null;
}

// "Jul 4, 2020 · <link to activity>" for a popup line.
function ecoActivityLine(actId, name, date) {
    const label = escapeEcoHtml(name || 'Activity');
    const link = actId
        ? `<a class="activity-popup-link" href="https://www.strava.com/activities/${encodeURIComponent(actId)}" target="_blank" rel="noopener">${label}</a>`
        : label;
    return `${escapeEcoHtml(date ? formatActivityDate(date) : '?')} · ${link}`;
}

// Visited patches per region code.
function ecoPatchesVisitedByCode() {
    const byCode = {};
    for (const id of ecoPatchFirst.keys()) {
        const code = ecoFeatures[id]?.properties.US_L4CODE;
        if (code) byCode[code] = (byCode[code] || 0) + 1;
    }
    return byCode;
}

function ecoPopupHtml(feature) {
    const p = feature.properties;
    const l3 = ecoL3Info[p.US_L3CODE];
    const visitedInL3 = l3 ? l3.l4s.filter(c => visitedEcoCodes.has(c)).length : 0;
    const disc = ecoDiscoveries[p.US_L4CODE];
    const visited = visitedEcoCodes.has(p.US_L4CODE);
    const patchActId = ecoPatchFirst.get(feature.id);
    const regionLine = disc ? ecoActivityLine(disc.actId, disc.actName, disc.date) : '';
    let status;
    if (patchActId != null) {
        // Both first visits, even when one activity did both: this patch, and
        // the zone (this Level IV code anywhere).
        const act = ecoActivity(patchActId);
        const patchLine = disc && disc.actId === patchActId ? regionLine : ecoActivityLine(patchActId, act?.n, act?.d);
        status = `<div class="activity-popup-date">Patch first visited: ${patchLine}</div>`
            + (regionLine ? `<div class="activity-popup-date">Zone first visited: ${regionLine}</div>` : '');
    } else if (visited) {
        status = `<div class="activity-popup-date" style="color:#888">Not this patch yet — zone reached elsewhere</div>`
            + (regionLine ? `<div class="activity-popup-date">Zone first visited: ${regionLine}</div>` : '');
    } else {
        status = '<div class="activity-popup-date" style="color:#888">Not yet visited</div>';
    }
    const patchTotal = ecoL4Info[p.US_L4CODE]?.patches || 1;
    const patchLine = patchTotal > 1
        ? `<div class="activity-popup-date">Patches: ${ecoPatchesVisitedByCode()[p.US_L4CODE] || 0} / ${patchTotal} visited</div>`
        : '';
    status = patchLine + status;
    const tagColor = visited ? ecoRegionColor(p.US_L4CODE) : '#aaa';
    const context = p.L3_ONLY
        ? '<div class="activity-popup-date">Alaska — Level III only (no Level IV data)</div>'
        : `<div class="activity-popup-date">${escapeEcoHtml(p.US_L3CODE)} ${escapeEcoHtml(p.US_L3NAME)} — ${visitedInL3} / ${l3 ? l3.l4s.length : '?'} visited</div>`;
    return `
        <div class="activity-popup-inner">
            <div class="activity-popup-type" style="color:${tagColor}">${escapeEcoHtml(p.US_L4CODE)} · ${p.L3_ONLY ? 'Alaska Level III' : 'Level IV'}</div>
            <div class="activity-popup-name">${escapeEcoHtml(p.US_L4NAME)}</div>
            ${context}
            ${status}
        </div>`;
}

function renderEcoregionMap(geojson, renderer) {
    const completedL3 = ecoCompletedL3();
    ecoGeoJsonLayer = L.geoJSON(geojson, {
        renderer,
        style: f => ecoFeatureStyle(f, completedL3),
        onEachFeature: (feature, layer) => {
            layer.bindPopup(() => ecoPopupHtml(feature), { className: 'activity-popup' });
        },
    }).addTo(ecoMap);
}

function renderEcoregionStats() {
    const el = document.getElementById('ecoregion-stats-bar');
    if (!el) return;
    const byL3 = ecoVisitedByL3();
    const l3Visited = Object.keys(byL3).filter(l3 => ecoL3Info[l3]).length;
    const l3Complete = ecoCompletedL3().size;
    const biomes = new Set(Object.keys(byL3).map(l3 => ecoL3Info[l3]?.biome).filter(Boolean)).size;
    const pct = ecoTotals.l4 ? ((visitedEcoCodes.size / ecoTotals.l4) * 100).toFixed(1) : '0.0';
    el.innerHTML = `
        <div class="county-stat-item">
            <span class="county-stat-number">${visitedEcoCodes.size.toLocaleString()} / ${ecoTotals.l4.toLocaleString()}</span>
            <span class="county-stat-label">Level IV (${pct}%)</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${l3Visited} / ${ecoTotals.l3}</span>
            <span class="county-stat-label">Level III</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${l3Complete}</span>
            <span class="county-stat-label">Level III Complete</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${biomes} / ${ecoTotals.biomes}</span>
            <span class="county-stat-label">Biomes</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${ecoPatchFirst.size.toLocaleString()}</span>
            <span class="county-stat-label">Patches / ${ecoTotals.patches.toLocaleString()}</span>
        </div>`;
}

function renderEcoregionLegend() {
    const el = document.getElementById('ecoregion-legend');
    if (!el) return;
    el.innerHTML = `
        <span class="map-legend-item"><span class="map-legend-dot" style="background:linear-gradient(135deg,#6fbf73,#d9a441,#5c8fd6)"></span>Visited (ecoregion colour)</span>
        <span class="map-legend-item"><span class="map-legend-dot" style="background:transparent;border:2px dashed #6fbf73"></span>Visited region, other patch</span>
        <span class="map-legend-item"><span class="map-legend-dot" style="background:transparent;border:2px solid ${ECO_GOLD}"></span>Level III complete</span>
        <span class="map-legend-item"><span class="map-legend-dot" style="background:rgba(255,255,255,0.15);border:1px solid rgba(255,255,255,0.35)"></span>Not yet visited</span>`;
}

// Fly to a Level III and outline it; the next pan / zoom / click clears it.
function focusOnEcoL3(l3Code) {
    if (!ecoMap) return;
    clearEcoFocus();
    const features = ecoFeatures.filter(f => f.properties.US_L3CODE === l3Code);
    if (!features.length) return;
    ecoFocusLayer = L.geoJSON({ type: 'FeatureCollection', features }, {
        style: { color: '#00E5FF', weight: 2, fillOpacity: 0, opacity: 0.95 },
        interactive: false,
    }).addTo(ecoMap);
    ecoMap.flyToBounds(ecoFocusLayer.getBounds(), { padding: [30, 30], duration: 0.8 });
    ecoMap.once('moveend', () => {
        ecoMap.on('dragstart', clearEcoFocus);
        ecoMap.on('zoomstart', clearEcoFocus);
        ecoMap.on('click', clearEcoFocus);
    });
    // On the website the map sits above the table — bring it into view.
    const mapEl = document.getElementById('ecoregion-map');
    if (mapEl && mapEl.getBoundingClientRect().bottom < 0) mapEl.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
}

function clearEcoFocus() {
    if (!ecoFocusLayer || !ecoMap) return;
    ecoMap.off('dragstart', clearEcoFocus);
    ecoMap.off('zoomstart', clearEcoFocus);
    ecoMap.off('click', clearEcoFocus);
    ecoMap.removeLayer(ecoFocusLayer);
    ecoFocusLayer = null;
}

// Sortable header row shared by the two ecoregion tables.
function ecoTableHead(headers, sortState, rerender, ascCols) {
    const thead = document.createElement('thead');
    const tr = document.createElement('tr');
    headers.forEach(({ label, col, center }) => {
        const th = document.createElement('th');
        const isActive = sortState.col === col;
        th.classList.add('sortable');
        if (isActive) th.classList.add('sort-active');
        if (center) th.style.textAlign = 'center';
        const indicator = document.createElement('span');
        indicator.className = 'sort-indicator';
        indicator.textContent = isActive ? (sortState.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';
        th.appendChild(document.createTextNode(label));
        th.appendChild(indicator);
        th.addEventListener('click', () => {
            if (sortState.col === col) {
                sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc';
            } else {
                sortState.col = col;
                sortState.dir = ascCols.includes(col) ? 'asc' : 'desc';
            }
            rerender();
        });
        tr.appendChild(th);
    });
    thead.appendChild(tr);
    return thead;
}

const ecoL3SortState = { col: 'pct', dir: 'desc' };

// Every Level III with its Level IV progress. Clicking a row focuses the map
// on it and lists its Level IVs — visited and still to go.
function renderEcoL3Progress() {
    const el = document.getElementById('ecoregion-l3-table');
    if (!el) return;
    const byL3 = ecoVisitedByL3();
    const rows = Object.values(ecoL3Info).map(l3 => {
        const visited = byL3[l3.code] || 0;
        return { ...l3, visited, total: l3.l4s.length, pct: visited / l3.l4s.length };
    });
    const dir = ecoL3SortState.dir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
        switch (ecoL3SortState.col) {
            case 'name':    return dir * a.name.localeCompare(b.name);
            case 'biome':   return dir * a.biome.localeCompare(b.biome) || a.name.localeCompare(b.name);
            case 'visited': return dir * (a.visited - b.visited) || a.name.localeCompare(b.name);
            case 'total':   return dir * (a.total - b.total) || a.name.localeCompare(b.name);
            case 'pct':     return dir * (a.pct - b.pct) || dir * (a.visited - b.visited) || a.name.localeCompare(b.name);
            default:        return 0;
        }
    });

    const table = document.createElement('table');
    table.className = 'travel-table';
    table.appendChild(ecoTableHead([
        { label: 'Level III', col: 'name' },
        { label: 'Biome', col: 'biome' },
        { label: 'Visited', col: 'visited', center: true },
        { label: 'Total', col: 'total', center: true },
        { label: '%', col: 'pct', center: true },
    ], ecoL3SortState, renderEcoL3Progress, ['name', 'biome']));

    const tbody = document.createElement('tbody');
    for (const r of rows) {
        const complete = r.visited === r.total;
        const open = ecoExpandedL3.has(r.code);
        const tr = document.createElement('tr');
        tr.className = 'state-row';
        tr.title = 'Show this region on the map and list its Level IV ecoregions';
        tr.innerHTML = `
            <td><span class="eco-swatch" style="background:${ecoL3Color(r.code)}"></span>${open ? '▾' : '▸'} ${escapeEcoHtml(r.code)} ${escapeEcoHtml(r.name)}${r.alaska ? ' <span class="eco-ak">AK</span>' : ''}${complete ? ` <span style="color:${ECO_GOLD}">★</span>` : ''}</td>
            <td>${escapeEcoHtml(r.biome)}</td>
            <td style="text-align:center">${r.visited}</td>
            <td style="text-align:center">${r.total}</td>
            <td style="text-align:center">${(r.pct * 100).toFixed(0)}%</td>`;
        tr.addEventListener('click', () => {
            if (ecoExpandedL3.has(r.code)) {
                ecoExpandedL3.delete(r.code);
            } else {
                ecoExpandedL3.add(r.code);
                focusOnEcoL3(r.code);
            }
            renderEcoL3Progress();
        });
        tbody.appendChild(tr);

        if (open) {
            const detail = document.createElement('tr');
            detail.className = 'eco-l4-row';
            const patchesByCode = ecoPatchesVisitedByCode();
            const chips = r.l4s.map(code => {
                const info = ecoL4Info[code];
                const done = visitedEcoCodes.has(code);
                const style = done ? ` style="border-color:${ecoRegionColor(code)}"` : '';
                const pieces = info?.patches > 1 ? ` · ${patchesByCode[code] || 0}/${info.patches}` : '';
                return `<span class="eco-l4-chip${done ? ' visited' : ''}"${style}>${done ? '✓' : '○'} ${escapeEcoHtml(code)} ${escapeEcoHtml(info?.name)}${pieces}</span>`;
            }).join('');
            detail.innerHTML = `<td colspan="5"><div class="eco-l4-chips">${chips}</div></td>`;
            tbody.appendChild(detail);
        }
    }
    table.appendChild(tbody);

    // 85 rows: starts collapsed, then keeps whatever state the user left it in.
    const body = el.querySelector('.collapsible-body');
    const wasOpen = body ? body.style.display !== 'none' : false;
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    const l3Visited = rows.filter(r => r.visited > 0).length;
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`Level III Progress (${l3Visited} / ${rows.length})`, wrapper, { collapsed: !wasOpen }));
}

const ecoRecentSortState = { col: 'date', dir: 'desc' };

function renderRecentEcoregions() {
    const el = document.getElementById('ecoregion-recent-table');
    if (!el) return;
    let rows = Object.entries(ecoDiscoveries)
        .filter(([code]) => ecoL4Info[code] && visitedEcoCodes.has(code))
        .map(([code, disc]) => ({ code, disc, info: ecoL4Info[code], l3: ecoL3Info[ecoL4Info[code].l3] }));

    const dir = ecoRecentSortState.dir === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
        switch (ecoRecentSortState.col) {
            case 'name':     return dir * a.info.name.localeCompare(b.info.name);
            case 'l3':       return dir * (a.l3?.name || '').localeCompare(b.l3?.name || '');
            case 'activity': return dir * (a.disc.actName || '').localeCompare(b.disc.actName || '');
            case 'date': {
                const dateCmp = (a.disc.date || '').localeCompare(b.disc.date || '');
                if (dateCmp !== 0) return dir * dateCmp;
                return dir * ((a.disc.actId || 0) - (b.disc.actId || 0));
            }
            default: return 0;
        }
    });
    rows = rows.slice(0, 25);
    if (!rows.length) { el.innerHTML = ''; return; }

    const table = document.createElement('table');
    table.className = 'travel-table';
    table.appendChild(ecoTableHead([
        { label: 'Ecoregion', col: 'name' },
        { label: 'Level III', col: 'l3' },
        { label: 'Discovered By', col: 'activity' },
        { label: 'Date', col: 'date' },
    ], ecoRecentSortState, renderRecentEcoregions, ['name', 'l3']));

    const tbody = document.createElement('tbody');
    for (const { code, disc, info, l3 } of rows) {
        const href = disc.actId ? `https://www.strava.com/activities/${encodeURIComponent(disc.actId)}` : null;
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td><span class="eco-swatch" style="background:${ecoRegionColor(code)}"></span>${escapeEcoHtml(code)} ${escapeEcoHtml(info.name)}</td>
            <td>${escapeEcoHtml(l3?.name || info.l3)}</td>
            <td>${href
                ? `<a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${escapeEcoHtml(disc.actName)}</a>`
                : escapeEcoHtml(disc.actName || '—')}</td>
            <td>${disc.date ? formatActivityDate(disc.date) : '—'}</td>`;
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);

    const wasOpen = el.querySelector('.collapsible-body')?.style.display !== 'none';
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`Recently Discovered (${rows.length})`, wrapper, { collapsed: !wasOpen }));
}

async function saveEcoregionsToWorker() {
    try {
        const res = await savePost('/ecoregions/save', {
            v:            ECO_DETECT_VERSION,
            patchCount:   ecoFeatures.length,
            patches:      Object.fromEntries(ecoPatchFirst),
            codes:        [...visitedEcoCodes],
            processedIds: [...ecoProcessedIds],
            discoveries:  ecoDiscoveries,
            order:        discoveryOrderStamp(),
        });
        if (!res) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        dbg(`Ecoregion data saved: ${data.ecoregions} Level IV`);
    } catch (err) {
        dbg(`Ecoregion save failed: ${err.message}`);
    }
}

async function resetEcoregionData() {
    if (!confirm('Clear all ecoregion detection data from the server? This will force a full re-detection on next Ecoregion Hunter open.')) return;
    try {
        await adminPost('/ecoregions/reset');
        // Drop the map so the next open builds it (and re-detects) from scratch.
        clearEcoFocus();
        if (ecoMap) { ecoMap.remove(); ecoMap = null; }
        ecoGeoJsonLayer = null;
        ecoMapInitialized = false;
        const section = document.getElementById('ecoregion-section');
        const btn = document.getElementById('ecoregion-toggle-btn');
        if (section) section.style.display = 'none';
        if (btn) btn.textContent = 'Show map';
        visitedEcoCodes.clear();
        ecoProcessedIds.clear();
        ecoPatchFirst.clear();
        ecoDiscoveries = {};
        dbg('Ecoregion data reset. Reopen Ecoregion Hunter to re-detect.');
    } catch (err) {
        dbg(`Ecoregion reset failed: ${err.message}`);
    }
}

function setEcoStatus(msg) {
    const el = document.getElementById('ecoregion-status');
    if (el) el.textContent = msg;
}

// ── Map ───────────────────────────────────────────────────────────────────────

const GROUP_COLORS = {
    'Foot Sports':  '#FF2D55',   // hot red: pops on dark + grey basemaps, apart from bike orange and the hunters' green fills
    'Bike Sports':  '#FF9800',
    'Snow Sports':  '#90CAF9',
    'Water Sports': '#42A5F5',
    'Other':        '#9E9E9E',
};

let stravaMap = null;
let mapInitialized = false;
let stravaMapIsDark = true;   // tracks active basemap so routes can pop on light tiles
// Each entry: { layer: L.polyline, type: string }
let mapLayers = [];

// Shared polyline cache — fetched once, reused by Activity Map, County Hunter, Tile Hunter
let cachedPolylines = null;
let cachedPolylinesFor = null;  // the currentSlim array that cachedPolylines was derived from

// Each slim entry carries its own polyline (`p`), so this list is derived from
// currentSlim and index i always belongs to currentSlim[i]. (Stays async: the
// callers await it.)
async function loadPolylines() {
    if (cachedPolylines === null || cachedPolylinesFor !== currentSlim) {
        cachedPolylines = currentSlim.map(a => a.p || '');
        cachedPolylinesFor = currentSlim;
        dbg(`Polylines: ${cachedPolylines.length} total, ${cachedPolylines.filter(Boolean).length} with GPS`);
    }
    return cachedPolylines;
}

// Canvas renderer for activity routes that's forgiving to tap. Routes are
// 1–2 px lines, so Leaflet's default renderer (tolerance 0, and the last route
// drawn wins) needed a pixel-perfect tap on a phone. This one counts a tap
// within a fingertip of a line (ROUTE_TAP_PX on touch screens) and, when
// several routes are that close, opens the one nearest the finger rather than
// whichever was drawn last. Fills (polygons sharing the canvas, e.g. the
// ecoregion map) only win when no route is in reach, and a fill whose inside
// holds the point beats one that only counts it through the tap tolerance on
// its edge: a narrow patch sitting in another's hole (the 26i sliver through
// Elizabeth, CO, inside 26j) would otherwise lose every tap to the
// surrounding polygon drawn after it, or win only when the tap landed more
// than the tolerance from both edges. Hover keeps Leaflet's own hit test with
// the same tolerance.
const ROUTE_TAP_PX = 14;   // touch: about half a fingertip each side of the line
const ROUTE_CLICK_PX = 4;  // mouse
const RouteCanvas = L.Canvas.extend({
    options: { tolerance: L.Browser.touch ? ROUTE_TAP_PX : ROUTE_CLICK_PX },

    _onClick(e) {
        const map = this._map;
        const point = map.mouseEventToLayerPoint(e);
        const isClick = e.type === 'click' || e.type === 'preclick';
        let nearest = null, nearestD = Infinity, topFill = null, insideFill = null;
        for (let order = this._drawFirst; order; order = order.next) {
            const layer = order.layer;
            if (!layer.options.interactive || !layer._containsPoint(point)) continue;
            if (isClick && map._draggableMoved(layer)) continue;
            if (layer instanceof L.Polygon || !layer._parts) {
                topFill = layer;
                if (layer instanceof L.Polygon && pointInsideParts(point, layer._parts)) insideFill = layer;
                continue;
            }
            const d = distanceToParts(point, layer._parts);
            if (d <= nearestD) { nearest = layer; nearestD = d; }  // ties: drawn last wins
        }
        const hit = nearest || insideFill || topFill;
        // Let the map's own click handlers know a route took this click (the
        // map fires 'click' after the route does), e.g. Tile Hunter's tile popup.
        if (nearest && isClick) e._routeHit = true;
        this._fireEvent(hit ? [hit] : false, e);
    },
});

// Smallest pixel distance from a point to a path's projected parts.
function distanceToParts(p, parts) {
    let best = Infinity;
    for (const part of parts) {
        if (part.length === 1) { best = Math.min(best, p.distanceTo(part[0])); continue; }
        for (let k = 1; k < part.length; k++) {
            const d = L.LineUtil.pointToSegmentDistance(p, part[k - 1], part[k]);
            if (d < best) best = d;
        }
    }
    return best;
}

// Even-odd ray cast over a polygon's projected parts (holes included), with no
// tolerance — Leaflet's Polygon._containsPoint also counts its stroke.
function pointInsideParts(p, parts) {
    let inside = false;
    for (const part of parts) {
        for (let j = 0, k = part.length - 1; j < part.length; k = j++) {
            const a = part[j], b = part[k];
            if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
        }
    }
    return inside;
}

function routeRenderer(options) { return new RouteCanvas(options); }

// Draws all activity polylines onto any Leaflet map instance.
// Uses the shared cache so the fetch only ever happens once per page load.
// Options:
//   color       — fixed colour string; omit to use per-group colours
//   interactive — if true, adds popups + hover highlight (like Activity Map)
//   filter      — (slim) => boolean; omit to draw every activity. Region maps
//                 use it to draw only the routes inside the country on screen.
//   renderer    — canvas renderer to draw into; omit for a new one. A map whose
//                 other clickable layers are on canvas passes its own, since
//                 only the topmost canvas receives clicks.
// Returns the array of created polyline layers so callers can restyle them
// later (e.g. swap a fixed white overlay to dark when the basemap goes light).
async function addPolylineOverlay(targetMap, { color = null, interactive = false, filter = null, renderer = null } = {}) {
    let polylines;
    try { polylines = await loadPolylines(); }
    catch (err) { dbg(`Polyline overlay failed: ${err.message}`); return []; }

    renderer = renderer || routeRenderer();
    const layers = [];
    polylines.forEach((encoded, i) => {
        if (!encoded) return;
        const slim = currentSlim[i];
        if (!slim) return;
        if (filter && !filter(slim)) return;
        const points = decodePolyline(encoded);
        if (!points.length) return;
        const c = color || GROUP_COLORS[getGroup(slim.t)] || GROUP_COLORS['Other'];
        const layer = L.polyline(points, { color: c, weight: 1.2, opacity: 0.45, renderer })
            .addTo(targetMap);
        layers.push(layer);

        if (interactive) {
            layer.bindPopup(buildActivityPopup(slim), { className: 'activity-popup' });
            layer.on('mouseover', function () { this.setStyle({ opacity: 0.9, weight: 3 }); });
            layer.on('mouseout',  function () { this.setStyle({ opacity: 0.45, weight: 1.2 }); });
        }
    });
    return layers;
}

function toggleMap() {
    const section = document.getElementById('map-section');
    const btn = document.getElementById('map-toggle-btn');
    if (!section) return;

    const opening = section.style.display === 'none';
    section.style.display = opening ? 'block' : 'none';
    if (btn) btn.textContent = opening ? 'Hide map' : 'Show map';

    if (opening && !mapInitialized) {
        initOnce('activity-map', initMap);
    } else if (opening && stravaMap) {
        // Leaflet loses track of its size when hidden; recalculate on reveal
        setTimeout(() => stravaMap.invalidateSize(), 50);
    }
}

async function initMap() {
    const container = document.getElementById('strava-map');
    const statusEl = document.getElementById('map-status');
    if (!container) return;

    setMapStatus('Initializing map…');

    // Canvas renderer handles thousands of polylines far better than SVG.
    // routeRenderer makes the thin lines tappable on touch (see RouteCanvas).
    const activityRenderer = routeRenderer();
    stravaMap = L.map('strava-map', {
        renderer: activityRenderer,
        preferCanvas: true,
        tap: false,  // avoid Leaflet's synthetic-click delay, which breaks the fullscreen gesture on mobile
        fullscreenControl: true,
        fullscreenControlOptions: { position: 'topleft' },
    }).setView([30, 0], 2);

    stravaMapIsDark = true;  // setupStravaBasemaps defaults to the dark basemap
    setupStravaBasemaps(stravaMap, {
        onThemeChange: (isDark) => { stravaMapIsDark = isDark; restyleActivityMapTheme(); },
    });
    new LocationControl().addTo(stravaMap);

    // Polylines via shared cache (derived from currentSlim)
    setMapStatus('Fetching routes…');
    let polylines;
    try {
        polylines = await loadPolylines();
    } catch (err) {
        dbg(`Polylines fetch failed: ${err.message}`);
        setMapStatus('Failed to load routes.');
        return;
    }

    setMapStatus('Drawing routes…');

    mapLayers = [];
    const allPoints = [];

    polylines.forEach((encoded, i) => {
        if (!encoded) return;
        const slim = currentSlim[i];
        if (!slim) return;

        const points = decodePolyline(encoded);
        if (points.length === 0) return;

        const group = getGroup(slim.t);
        const color = GROUP_COLORS[group] || GROUP_COLORS['Other'];
        const visible = activityShown(slim);

        const layer = L.polyline(points, {
            color,
            weight: routeBaseWeight(stravaMapIsDark),
            opacity: visible ? routeBaseOpacity(stravaMapIsDark) : 0,
            interactive: visible,
        }).addTo(stravaMap);

        layer.bindPopup(buildActivityPopup(slim), { className: 'activity-popup' });
        layer.on('mouseover', function () { if (activityShown(slim)) this.setStyle({ opacity: 0.95, weight: routeBaseWeight(stravaMapIsDark) + 1.5 }); });
        layer.on('mouseout',  function () { if (activityShown(slim)) this.setStyle({ opacity: routeBaseOpacity(stravaMapIsDark), weight: routeBaseWeight(stravaMapIsDark) }); });

        mapLayers.push({ layer, type: slim.t, slim });
        if (visible) points.forEach(p => allPoints.push(p));
    });

    if (allPoints.length > 0) {
        stravaMap.fitBounds(allPoints, { padding: [20, 20] });
    }

    renderMapLegend();
    mapInitialized = true;

    const drawn = mapLayers.length;
    setMapStatus(`${drawn.toLocaleString()} routes`);
    dbg(`Map rendered: ${drawn} polylines`);
}

// Show/hide polylines to match the current deactivatedTypes filter state
function updateMapFilters() {
    if (!mapInitialized) return;
    const op = routeBaseOpacity(stravaMapIsDark);
    const w  = routeBaseWeight(stravaMapIsDark);
    mapLayers.forEach(({ layer, slim }) => {
        const visible = activityShown(slim);
        layer.setStyle({ opacity: visible ? op : 0, weight: w });
        layer.options.interactive = visible;
    });
}

// Re-apply route opacity/weight when the basemap switches dark↔light so routes
// stay punchy on light tiles. Respects the current activity-type filter state.
function restyleActivityMapTheme() {
    if (!mapInitialized) return;
    const op = routeBaseOpacity(stravaMapIsDark);
    const w  = routeBaseWeight(stravaMapIsDark);
    mapLayers.forEach(({ layer, slim }) => {
        const visible = activityShown(slim);
        layer.setStyle({ opacity: visible ? op : 0, weight: w });
    });
}

function renderMapLegend() {
    const el = document.getElementById('map-legend');
    if (!el) return;
    // Only show groups that have at least one drawn polyline
    const presentGroups = [...new Set(mapLayers.map(({ type }) => getGroup(type)))];
    el.innerHTML = GROUP_KEYS
        .filter(g => presentGroups.includes(g))
        .map(g => `<span class="map-legend-item">
            <span class="map-legend-dot" style="background:${GROUP_COLORS[g]}"></span>${g}
        </span>`)
        .join('');
}

function setMapStatus(msg) {
    const el = document.getElementById('map-status');
    if (el) el.textContent = msg;
}

function buildActivityPopup(slim) {
    const name = escHtml(slim.n || 'Untitled Activity');
    const type = escHtml(typeLabel(slim.t));
    const date = slim.d ? formatActivityDate(slim.d) : '';
    const group = getGroup(slim.t);
    const color = GROUP_COLORS[group] || GROUP_COLORS['Other'];
    const href = slim.i ? `https://www.strava.com/activities/${slim.i}` : null;
    const nameHtml = href
        ? `<a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${name}</a>`
        : name;
    return `
        <div class="activity-popup-inner">
            <div class="activity-popup-type" style="color:${color}">${type}</div>
            <div class="activity-popup-name">${nameHtml}</div>
            ${date ? `<div class="activity-popup-date">${date}</div>` : ''}
        </div>`;
}

function formatActivityDate(dateStr) {
    // dateStr is "YYYY-MM-DD" from start_date_local
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

// Google encoded polyline decoder (no library needed)
function decodePolyline(encoded) {
    const points = [];
    let index = 0, lat = 0, lng = 0;
    while (index < encoded.length) {
        let b, shift = 0, result = 0;
        do {
            b = encoded.charCodeAt(index++) - 63;
            result |= (b & 0x1f) << shift;
            shift += 5;
        } while (b >= 0x20);
        lat += (result & 1) ? ~(result >> 1) : (result >> 1);

        shift = 0; result = 0;
        do {
            b = encoded.charCodeAt(index++) - 63;
            result |= (b & 0x1f) << shift;
            shift += 5;
        } while (b >= 0x20);
        lng += (result & 1) ? ~(result >> 1) : (result >> 1);

        points.push([lat / 1e5, lng / 1e5]);
    }
    return points;
}

// ── City Hunter ───────────────────────────────────────────────────────────────
//
// Fetches the road/trail network for a configured city from OpenStreetMap via
// the Overpass API and determines which segments have been covered by activity
// polylines. OSM data is cached in localStorage (7-day TTL). Completion is
// derived from the shared polyline cache — no extra server storage needed.
//
// To add more cities later, add an entry to CITY_CONFIGS and update ACTIVE_CITY.

const CITY_CONFIGS = {
    'superior-co': {
        name: 'Superior, CO',
        bbox: [39.92, -105.20, 39.98, -105.08],
        center: [39.955, -105.135],
        zoom: 14,
        boundaryName: 'Superior',
        boundaryAdminLevel: '8',
        highways: 'residential|living_street|path|cycleway|pedestrian|track|unclassified|tertiary',
    },
    'boulder-co': {
        name: 'Boulder, CO',
        bbox: [39.97, -105.35, 40.09, -105.17],
        center: [40.015, -105.27],
        zoom: 13,
        boundaryName: 'Boulder',
        boundaryAdminLevel: '8',
        highways: 'residential|living_street|path|cycleway|pedestrian|track|unclassified|tertiary',
    },
    'boulder-county-co': {
        name: 'Boulder County, CO',
        bbox: [39.95, -105.67, 40.27, -105.06],
        center: [40.11, -105.36],
        zoom: 11,
        geoid: '08013',   // fetches boundary from local counties-us.json instead of Overpass
        highways: 'residential|living_street|path|cycleway|pedestrian|track|unclassified|tertiary|secondary',
    },
};
let ACTIVE_CITY = 'superior-co';
const VISIT_THRESHOLD_M = 25; // a node is "visited" if any polyline point is within 25 m
const OVERPASS_MIRRORS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
];

// fetch() with a deadline covering the whole response, body included. A busy
// public server can hold a request open for minutes before answering 504.
async function fetchWithTimeout(url, opts, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { ...opts, signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
    } catch (e) {
        throw e.name === 'AbortError' ? new Error(`timed out after ${timeoutMs / 1000}s`) : e;
    } finally {
        clearTimeout(timer);
    }
}

// Run an Overpass query, trying each mirror in turn. Public Overpass load is
// bursty, so once every mirror has failed it waits and goes round again
// (`rounds`). A 200 whose remark reports a runtime error (query timeout, out
// of memory) holds partial data, so it counts as a failure and is never cached.
// The mirror that answered last goes first next time: when one mirror is down or
// refusing (often for days), every query would otherwise wait on it first.
let overpassPreferredMirror = 0;

// A mirror that goes silent MIRROR_BENCH_AFTER times in a row (times out or
// can't be reached, as opposed to answering with an error) is skipped for
// MIRROR_BENCH_MS, then gets one probe. Without this, a mirror that never
// answers costs a full timeout on every query that falls through to it: in one
// 4.5-hour peak refresh two of the three mirrors timed out 94 times each (55 s
// apiece, ~3 h) and never answered once, while every success came from the
// first. A mirror answering 502 / 429 is up but busy, so that resets its count,
// as does a mirror that answered within MIRROR_TRUST_MS. The last mirror still
// in play is never benched, so a query always has somewhere to go. Remembered
// in localStorage so the next visit starts informed.
const MIRROR_BENCH_AFTER = 3;
const MIRROR_BENCH_MS = 30 * 60 * 1000;
const MIRROR_TRUST_MS = 6 * 60 * 60 * 1000;
const MIRROR_HEALTH_KEY = 'overpass_mirror_health';
let overpassMirrorHealth = (() => {
    try { return JSON.parse(localStorage.getItem(MIRROR_HEALTH_KEY)) || {}; } catch { return {}; }
})();

function mirrorBenched(mirror, now = Date.now()) {
    return (overpassMirrorHealth[mirror]?.benchedUntil || 0) > now;
}

// outcome: 'ok' (data), 'busy' (an HTTP error or runtime-error remark), 'silent'
function recordMirrorResult(mirror, outcome) {
    const now = Date.now();
    const h = overpassMirrorHealth[mirror] || { silent: 0, benchedUntil: 0, lastOk: 0 };
    if (outcome === 'ok') h.lastOk = now;
    if (outcome !== 'silent' || now - (h.lastOk || 0) < MIRROR_TRUST_MS) {
        h.silent = 0;
        h.benchedUntil = 0;
    } else {
        h.silent = (h.silent || 0) + 1;
        const othersInPlay = OVERPASS_MIRRORS.some(m => m !== mirror && !mirrorBenched(m, now));
        if (h.silent >= MIRROR_BENCH_AFTER && othersInPlay) {
            h.benchedUntil = now + MIRROR_BENCH_MS;
            dbg(`Overpass mirror ${mirror}: no answer ${h.silent} times in a row — skipping it for ${MIRROR_BENCH_MS / 60000} min`);
        }
    }
    overpassMirrorHealth[mirror] = h;
    try { localStorage.setItem(MIRROR_HEALTH_KEY, JSON.stringify(overpassMirrorHealth)); } catch {}
}

async function fetchOverpass(query, { label, timeoutMs, rounds = 2, onStatus }) {
    for (let round = 0; round < rounds; round++) {
        if (round > 0) {
            const wait = 15000 * round;
            dbg(`${label}: every Overpass mirror failed — retrying in ${wait / 1000}s`);
            onStatus?.(`OpenStreetMap is busy — retrying in ${wait / 1000}s…`);
            await new Promise(r => setTimeout(r, wait));
        }
        const order = OVERPASS_MIRRORS.map((_, i) => (overpassPreferredMirror + i) % OVERPASS_MIRRORS.length);
        const live = order.filter(m => !mirrorBenched(OVERPASS_MIRRORS[m]));
        const tries = live.length ? live : order;
        for (let i = 0; i < tries.length; i++) {
            const m = tries[i];
            const mirror = OVERPASS_MIRRORS[m];
            if (i > 0 || round > 0) onStatus?.(`OpenStreetMap is busy — trying server ${i + 1} of ${tries.length}…`);
            try {
                const data = await fetchWithTimeout(mirror, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: 'data=' + encodeURIComponent(query),
                }, timeoutMs);
                if (/runtime error/i.test(data.remark || '')) throw Object.assign(new Error(data.remark), { answered: true });
                overpassPreferredMirror = m;
                recordMirrorResult(mirror, 'ok');
                return data;
            } catch (e) {
                recordMirrorResult(mirror, e.answered || /^HTTP \d/.test(e.message) ? 'busy' : 'silent');
                dbg(`${label}: Overpass mirror ${mirror} failed (${e.message})${i + 1 < tries.length ? ', trying next…' : ''}`);
            }
        }
    }
    throw new Error('All Overpass mirrors failed');
}

// Read a { ts, … } localStorage cache entry. An expired entry is still
// returned (fresh: false) so a failed refresh can fall back to it.
function readTimedCache(key, ttl) {
    try {
        const entry = JSON.parse(localStorage.getItem(key));
        if (entry && entry.ts) return { entry, fresh: Date.now() - entry.ts < ttl };
    } catch {}
    return { entry: null, fresh: false };
}

function cacheAgeText(ts) {
    const days = Math.floor((Date.now() - ts) / 86400000);
    return days >= 1 ? `${days} day${days === 1 ? '' : 's'} old` : 'from today';
}

let cityMap = null;
let cityMapInitialized = false;
let cityInitGen = 0;            // bumped by each init start and each city switch; a stale init bails
let cityNodeLayer = null;       // L.LayerGroup of unvisited node markers
let cityActivityLayer = null;   // L.LayerGroup of activity polylines
let cityMapIsDark = true;       // tracks active basemap so not-started roads + boundary contrast
let cityNotStartedLayers = [];  // pct===0 road lines kept for basemap-change restyling
let cityBoundaryLayers = [];    // boundary polylines kept for basemap-change restyling
let cityNodesVisible = false;
let cityActivitiesVisible = false;

function toggleCityMap() {
    const section = document.getElementById('city-section');
    const btn = document.getElementById('city-toggle-btn');
    if (!section) return;
    const opening = section.style.display === 'none';
    section.style.display = opening ? 'block' : 'none';
    if (btn) btn.textContent = opening ? 'Hide map' : 'Show map';
    if (opening && !cityMapInitialized) {
        initCityMap();
    } else if (opening && cityMap) {
        setTimeout(() => cityMap.invalidateSize(), 50);
    }
}

function switchCity(cityKey) {
    if (!CITY_CONFIGS[cityKey] || cityKey === ACTIVE_CITY) return;
    ACTIVE_CITY = cityKey;
    cityInitGen++;  // an init still in flight for the old city is now stale

    // Tear down existing map and state
    if (cityMap) { cityMap.remove(); cityMap = null; }
    cityMapInitialized = false;
    cityNodeLayer = null;
    cityActivityLayer = null;
    cityNodesVisible = false;
    cityActivitiesVisible = false;

    // If the section is already open, kick off a fresh load
    const section = document.getElementById('city-section');
    if (section && section.style.display !== 'none') {
        initCityMap();
    }
}

// Persist just a headline for City / Trail Hunter (their coverage is computed
// here from Overpass data and otherwise never stored) so /summary can show it
// on the overview cards and app home. Skipped when unchanged since the last
// report from this browser; failures are silent — an older worker has no
// /progress/save and the cards simply keep their caption.
async function reportHunterProgress(kind, key, name, completedWays) {
    const totalNodes   = completedWays.reduce((n, w) => n + w.total, 0);
    const visitedNodes = completedWays.reduce((n, w) => n + w.visited, 0);
    const report = {
        kind, key, name,
        complete: completedWays.filter(w => w.pct === 1).length,
        partial:  completedWays.filter(w => w.pct > 0 && w.pct < 1).length,
        total:    completedWays.length,
        pct:      totalNodes > 0 ? Math.round(visitedNodes / totalNodes * 1000) / 10 : 0,
    };
    const sig = `progress_${kind}_${key}`;
    const sigValue = `${report.complete}|${report.partial}|${report.total}|${report.pct}`;
    try { if (localStorage.getItem(sig) === sigValue) return; } catch {}
    try {
        const res = await savePost('/progress/save', report);
        if (!res) return;
        if (!res.ok) return;
        try { localStorage.setItem(sig, sigValue); } catch {}
        dbg(`${kind} progress saved: ${report.pct}% of ${name}`);
    } catch (err) {
        dbg(`${kind} progress save failed: ${err.message}`);
    }
}

async function initCityMap() {
    // A newer init (city switch, hide-then-show, post-sync rebuild) makes this
    // one stale: it stops after its next await and draws / saves nothing.
    const gen = ++cityInitGen;
    const cityKey = ACTIVE_CITY;
    const cfg = CITY_CONFIGS[cityKey];
    setCityStatus('Loading road network…');
    dbg(`City Hunter: initialising for ${cfg.name}`);

    let ways, polylines, boundarySegments;
    try {
        [ways, polylines, boundarySegments] = await Promise.all([
            fetchCityRoads(cfg),
            loadPolylines(),
            fetchCityBoundary(cfg),
        ]);
    } catch (err) {
        if (gen !== cityInitGen) return;
        dbg(`City Hunter error: ${err.message}`);
        setCityStatus('Failed to load city data.');
        return;
    }
    if (gen !== cityInitGen) return;

    // Assemble raw boundary way-segments into closed polygon rings, then
    // clip every OSM way so only nodes inside the city limits are counted.
    const boundaryPolygons = boundarySegments && boundarySegments.length
        ? assembleRings(boundarySegments) : [];

    if (boundaryPolygons.length) {
        const before = ways.length;
        ways = ways
            .map(way => ({
                ...way,
                coords: way.coords.filter(([lat, lng]) =>
                    boundaryPolygons.some(ring => pointInPolygon(lat, lng, ring))
                ),
            }))
            .filter(way => way.coords.length >= 2);
        dbg(`City boundary: clipped ${before - ways.length} ways outside limits (${ways.length} remain)`);
    }

    setCityStatus('Analysing coverage…');
    await new Promise(r => setTimeout(r, 0)); // yield before heavy computation
    if (gen !== cityInitGen) return;

    const pointIndex = buildPointIndex(polylines);
    const completedWays = computeWayCompletion(ways, pointIndex);

    cityMap = L.map('city-map', {
        tap: false,  // avoid Leaflet's synthetic-click delay, which breaks the fullscreen gesture on mobile
        fullscreenControl: true,
        fullscreenControlOptions: { position: 'topleft' },
    }).fitBounds([[cfg.bbox[0], cfg.bbox[1]], [cfg.bbox[2], cfg.bbox[3]]]);

    cityMapIsDark = true;  // setupStravaBasemaps defaults to the dark basemap; renderCityMap reads this
    setupStravaBasemaps(cityMap, {
        onThemeChange: (isDark) => { cityMapIsDark = isDark; restyleCityMapTheme(); },
    });
    new LocationControl().addTo(cityMap);

    renderCityMap(completedWays);
    renderCityStats(completedWays);

    // Draw boundary on the now-ready map (data already in hand — no second fetch)
    cityBoundaryLayers = [];
    if (boundaryPolygons.length) {
        boundaryPolygons.forEach(ring => {
            cityBoundaryLayers.push(L.polyline(ring, {
                color: routeOverlayColor(cityMapIsDark),
                weight: 3,
                opacity: 0.85,
                interactive: false,
            }).addTo(cityMap));
        });
        dbg(`City boundary: ${boundaryPolygons.length} polygon(s) drawn`);
    }

    cityMapInitialized = true;
    const done = completedWays.filter(w => w.pct === 1).length;
    setCityStatus('');
    dbg(`City Hunter: ${done}/${completedWays.length} ways complete`);
    reportHunterProgress('city', cityKey, cfg.name, completedWays);
}

// ── OSM road data ─────────────────────────────────────────────────────────────

async function fetchCityRoads(cfg) {
    const cacheKey = `city_hunter_${ACTIVE_CITY}`;
    const TTL = 7 * 24 * 60 * 60 * 1000; // 7 days

    const { entry: cached, fresh } = readTimedCache(cacheKey, TTL);
    if (cached && fresh) {
        dbg(`City roads: ${cached.ways.length} ways from localStorage cache`);
        return cached.ways;
    }

    setCityStatus('Fetching road network from OpenStreetMap…');
    const [south, west, north, east] = cfg.bbox;
    // A smaller declared timeout makes Overpass more willing to admit the query
    // when it is busy; the client deadline sits just above it.
    const query = `[out:json][timeout:60];`
        + `(way["highway"~"^(${cfg.highways})$"](${south},${west},${north},${east}););`
        + `out body;>;out skel qt;`;

    dbg('Overpass API: fetching ways…');
    let data;
    try {
        data = await fetchOverpass(query, {
            label: 'City roads',
            timeoutMs: 75000,
            rounds: cached ? 1 : 2,   // an expired copy is good enough to skip the retry wait
            onStatus: setCityStatus,
        });
    } catch (err) {
        if (!cached) throw err;
        dbg(`City roads: Overpass unavailable — using cached copy (${cacheAgeText(cached.ts)}, ${cached.ways.length} ways)`);
        return cached.ways;
    }
    const ways = parseOverpassWays(data);
    dbg(`City roads: ${ways.length} ways fetched from Overpass`);

    try { localStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), ways })); } catch {}
    return ways;
}

// Chain Overpass member-way segments into closed polygon rings.
// Segments arrive in arbitrary order and may need to be reversed to connect.
function assembleRings(segments) {
    const EPS = 0.00002; // ~2 m tolerance for endpoint matching
    const close = (a, b) => Math.abs(a[0] - b[0]) < EPS && Math.abs(a[1] - b[1]) < EPS;

    const remaining = segments.map(s => s.slice()); // shallow-copy each ring
    const rings = [];

    while (remaining.length > 0) {
        const ring = remaining.shift().slice();
        let grew = true;
        while (grew) {
            grew = false;
            for (let i = 0; i < remaining.length; i++) {
                const seg = remaining[i];
                const head = ring[0], tail = ring[ring.length - 1];
                if (close(tail, seg[0])) {
                    ring.push(...seg.slice(1));
                } else if (close(tail, seg[seg.length - 1])) {
                    ring.push(...seg.slice(0, -1).reverse());
                } else if (close(head, seg[seg.length - 1])) {
                    ring.unshift(...seg.slice(0, -1));
                } else if (close(head, seg[0])) {
                    ring.unshift(...seg.slice(1).reverse());
                } else {
                    continue;
                }
                remaining.splice(i, 1);
                grew = true;
                break;
            }
        }
        rings.push(ring);
    }
    return rings;
}

// Standard ray-casting point-in-polygon. Coords are [lat, lng].
function pointInPolygon(lat, lng, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [lati, lngi] = ring[i];
        const [latj, lngj] = ring[j];
        if (((lngi > lng) !== (lngj > lng)) &&
            (lat < (latj - lati) * (lng - lngi) / (lngj - lngi) + lati)) {
            inside = !inside;
        }
    }
    return inside;
}

// If the config has a FIPS geoid, pull the boundary from our local county GeoJSON
// instead of making an Overpass request.
async function fetchCountyBoundary(geoid) {
    const cacheKey = `city_boundary_county_${geoid}`;
    const TTL = 30 * 24 * 60 * 60 * 1000;
    try {
        const cached = JSON.parse(localStorage.getItem(cacheKey));
        if (cached && Date.now() - cached.ts < TTL) return cached.rings;
    } catch {}

    const geojson = await fetch('/data/counties-us.json').then(r => r.json());
    const feature = geojson.features.find(f => f.properties.GEOID === geoid);
    if (!feature) { dbg(`County boundary: GEOID ${geoid} not found`); return null; }

    const rings = [];
    const geom  = feature.geometry;
    // GeoJSON coords are [lng, lat] — convert to [lat, lng] for Leaflet
    const toRing = coords => coords.map(([lng, lat]) => [lat, lng]);

    if (geom.type === 'Polygon') {
        rings.push(toRing(geom.coordinates[0])); // outer ring only
    } else if (geom.type === 'MultiPolygon') {
        geom.coordinates.forEach(poly => rings.push(toRing(poly[0])));
    }

    dbg(`County boundary: ${rings.length} ring(s) from local GeoJSON for GEOID ${geoid}`);
    try { localStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), rings })); } catch {}
    return rings;
}

// cacheKey defaults to the city-scoped key; pass a custom key for Trail Hunter.
async function fetchCityBoundary(cfg, cacheKey = null) {
    if (cfg.geoid) return fetchCountyBoundary(cfg.geoid);
    if (!cfg.boundaryName) return null;
    const resolvedKey = cacheKey !== null ? cacheKey : `city_boundary_${ACTIVE_CITY}`;
    const TTL = 30 * 24 * 60 * 60 * 1000; // 30 days — boundaries rarely change

    const { entry: cached, fresh } = readTimedCache(resolvedKey, TTL);
    if (cached && fresh) return cached.rings;

    const [south, west, north, east] = cfg.bbox;
    const boundaryType = cfg.boundaryType || 'administrative';
    let query;
    if (boundaryType === 'administrative') {
        query = `[out:json][timeout:30];`
            + `relation["name"="${cfg.boundaryName}"]["boundary"="administrative"]`
            + `["admin_level"="${cfg.boundaryAdminLevel}"](${south},${west},${north},${east});`
            + `out geom;`;
    } else {
        // Non-administrative boundary (e.g. protected_area for national parks)
        query = `[out:json][timeout:60];`
            + `relation["name"="${cfg.boundaryName}"]["boundary"="${boundaryType}"]`
            + `(${south},${west},${north},${east});`
            + `out geom;`;
    }

    // No onStatus: this runs alongside the road / trail fetch, which owns the status line.
    let data;
    try {
        data = await fetchOverpass(query, {
            label: `Boundary ${cfg.boundaryName}`,
            timeoutMs: boundaryType === 'administrative' ? 45000 : 75000,
            rounds: cached ? 1 : 2,
        });
    } catch (err) {
        if (!cached) throw new Error(`Boundary fetch failed: ${err.message}`);
        dbg(`Boundary ${cfg.boundaryName}: Overpass unavailable — using cached copy (${cacheAgeText(cached.ts)})`);
        return cached.rings;
    }
    // Each relation member of type 'way' with role 'outer' carries geometry
    const rings = [];
    data.elements.forEach(el => {
        if (el.type !== 'relation') return;
        (el.members || []).forEach(m => {
            if (m.type === 'way' && (m.role === 'outer' || m.role === '') && m.geometry) {
                rings.push(m.geometry.map(pt => [pt.lat, pt.lon]));
            }
        });
    });

    try { localStorage.setItem(resolvedKey, JSON.stringify({ ts: Date.now(), rings })); } catch {}
    return rings;
}

function parseOverpassWays(data) {
    // Build node id → [lat, lon] lookup from the skel nodes
    const nodeMap = {};
    data.elements.forEach(el => {
        if (el.type === 'node') nodeMap[el.id] = [el.lat, el.lon];
    });

    return data.elements
        .filter(el => el.type === 'way' && el.tags?.highway)
        .map(way => ({
            id:      way.id,
            name:    way.tags.name || '',
            highway: way.tags.highway,
            coords:  (way.nodes || []).map(nid => nodeMap[nid]).filter(Boolean),
        }))
        .filter(way => way.coords.length >= 2);
}

// ── Coverage analysis ─────────────────────────────────────────────────────────

// Interpolate extra points along a segment so no gap exceeds maxSpacingM.
// Strava summary_polyline is simplified — raw points can be 50–200 m apart,
// meaning a segment can visually cross a node with no stored point nearby.
function densifySegment(lat1, lng1, lat2, lng2, maxSpacingM, out) {
    const d = metresApart(lat1, lng1, lat2, lng2);
    if (d <= maxSpacingM) return;
    const steps = Math.ceil(d / maxSpacingM);
    for (let s = 1; s < steps; s++) {
        const t = s / steps;
        out.push([lat1 + (lat2 - lat1) * t, lng1 + (lng2 - lng1) * t]);
    }
}

// Build a ~111 m grid of every decoded (and densified) polyline point for fast
// proximity checks. Grid cell = 0.001° ≈ 111 m; isNodeVisited searches 3×3 cells.
function buildPointIndex(polylines) {
    const G = 0.001;
    const MAX_SPACING_M = 15; // densify so no gap exceeds this
    const index = {};

    const addPt = (lat, lng) => {
        const key = `${Math.floor(lat / G)},${Math.floor(lng / G)}`;
        if (!index[key]) index[key] = [];
        index[key].push([lat, lng]);
    };

    polylines.forEach(encoded => {
        if (!encoded) return;
        const pts = decodePolyline(encoded);
        for (let i = 0; i < pts.length; i++) {
            const [lat, lng] = pts[i];
            addPt(lat, lng);
            if (i < pts.length - 1) {
                const [lat2, lng2] = pts[i + 1];
                const extra = [];
                densifySegment(lat, lng, lat2, lng2, MAX_SPACING_M, extra);
                extra.forEach(([a, b]) => addPt(a, b));
            }
        }
    });
    return index;
}

function isNodeVisited(lat, lng, index) {
    const G = 0.001;
    const r = Math.floor(lat / G);
    const c = Math.floor(lng / G);
    for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
            const pts = index[`${r + dr},${c + dc}`];
            if (!pts) continue;
            for (const [plat, plng] of pts) {
                if (metresApart(lat, lng, plat, plng) <= VISIT_THRESHOLD_M) return true;
            }
        }
    }
    return false;
}

function metresApart(lat1, lng1, lat2, lng2) {
    const dlat = (lat2 - lat1) * 111320;
    const dlng = (lng2 - lng1) * 111320 * Math.cos((lat1 + lat2) / 2 * Math.PI / 180);
    return Math.sqrt(dlat * dlat + dlng * dlng);
}

function computeWayCompletion(ways, pointIndex) {
    return ways.map(way => {
        const visitedFlags = way.coords.map(([lat, lng]) => isNodeVisited(lat, lng, pointIndex));
        const visited = visitedFlags.filter(Boolean).length;
        const pct = way.coords.length > 0 ? visited / way.coords.length : 0;
        return { ...way, visited, total: way.coords.length, pct, visitedFlags };
    });
}

// ── City rendering ────────────────────────────────────────────────────────────

function wayColor(pct, isDark = true) {
    if (pct === 1) return '#4CAF50';              // complete  — green
    if (pct > 0)   return '#FF9800';              // partial   — orange
    // untouched — faint; white on dark basemap, dark grey on light so it shows
    return isDark ? 'rgba(255,255,255,0.25)' : 'rgba(30,30,30,0.45)';
}

function renderCityMap(completedWays) {
    const renderer = L.canvas();
    const unvisitedMarkers = [];
    cityNotStartedLayers = [];

    completedWays.forEach(way => {
        const color       = wayColor(way.pct, cityMapIsDark);
        const complete    = way.pct === 1;
        const baseOpacity = way.pct === 0 ? 0.35 : 0.9;
        const baseWeight  = complete ? 3 : 2;

        // Thin visible line — non-interactive so the hit target below captures events
        const visibleLayer = L.polyline(way.coords, {
            color, weight: baseWeight, opacity: baseOpacity, interactive: false,
        }).addTo(cityMap);
        if (way.pct === 0) cityNotStartedLayers.push(visibleLayer);

        // Wide transparent hit target — easy to tap on mobile
        const layer = L.polyline(way.coords, {
            color, weight: 20, opacity: 0.001,
        }).addTo(cityMap);

        const pctLabel = (way.pct * 100).toFixed(0) + '%';
        const nameHtml = way.name
            ? escHtml(way.name)
            : `<em style="opacity:0.6">${escHtml(way.highway)}</em>`;
        // Popup heading uses a fixed readable colour (popup bg is always dark) so
        // a not-started road's dark-grey line colour doesn't vanish in the popup.
        const headColor = way.pct === 0 ? '#bbb' : color;
        layer.bindPopup(`
            <div class="activity-popup-inner">
                <div class="activity-popup-type" style="color:${headColor}">${escHtml(way.highway)}</div>
                <div class="activity-popup-name">${nameHtml}</div>
                <div class="activity-popup-date">${pctLabel} complete · ${way.visited} / ${way.total} nodes</div>
            </div>`, { className: 'activity-popup' });
        layer.on('mouseover', function () { visibleLayer.setStyle({ opacity: 1, weight: baseWeight + 1.5 }); });
        layer.on('mouseout',  function () { visibleLayer.setStyle({ opacity: baseOpacity, weight: baseWeight }); });

        // Collect only the truly unvisited nodes for the "remaining" overlay
        way.coords.forEach((coord, idx) => {
            if (!way.visitedFlags[idx]) {
                unvisitedMarkers.push(L.circleMarker(coord, {
                    radius: 3,
                    color: '#FF4444',
                    fillColor: '#FF4444',
                    fillOpacity: 0.85,
                    weight: 0,
                    renderer,
                    interactive: false,
                }));
            }
        });
    });

    cityNodeLayer = L.layerGroup(unvisitedMarkers);
}

// Recolour not-started roads + boundary lines when the basemap switches
// dark↔light. Complete (green) / partial (orange) roads contrast on either.
function restyleCityMapTheme() {
    const faint = wayColor(0, cityMapIsDark);
    cityNotStartedLayers.forEach(l => l.setStyle({ color: faint }));
    const bc = routeOverlayColor(cityMapIsDark);
    cityBoundaryLayers.forEach(l => l.setStyle({ color: bc }));
}

function renderCityStats(completedWays) {
    const el = document.getElementById('city-stats-bar');
    if (!el) return;
    const total   = completedWays.length;
    const done    = completedWays.filter(w => w.pct === 1).length;
    const partial = completedWays.filter(w => w.pct > 0 && w.pct < 1).length;
    const totalNodes   = completedWays.reduce((s, w) => s + w.total,   0);
    const visitedNodes = completedWays.reduce((s, w) => s + w.visited, 0);
    const remainingNodes = totalNodes - visitedNodes;
    const pct = totalNodes > 0 ? (visitedNodes / totalNodes * 100).toFixed(1) : '0.0';

    el.innerHTML = `
        <div class="county-stat-item">
            <span class="county-stat-number">${done.toLocaleString()}</span>
            <span class="county-stat-label">Complete</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${partial.toLocaleString()}</span>
            <span class="county-stat-label">Partial</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${total.toLocaleString()}</span>
            <span class="county-stat-label">Total Streets</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${pct}%</span>
            <span class="county-stat-label">Node Coverage</span>
        </div>
        <div class="stats-bar-actions">
            <button class="cache-refresh-btn" id="city-nodes-btn" onclick="toggleCityNodes()">
                Show remaining nodes
            </button>
            <button class="cache-refresh-btn" id="city-activities-btn" onclick="toggleCityActivities()">
                Show my activities
            </button>
        </div>`;
}

function toggleCityNodes() {
    if (!cityMap || !cityNodeLayer) return;
    cityNodesVisible = !cityNodesVisible;
    if (cityNodesVisible) {
        cityNodeLayer.addTo(cityMap);
    } else {
        cityNodeLayer.removeFrom(cityMap);
    }
    const btn = document.getElementById('city-nodes-btn');
    if (btn) btn.textContent = cityNodesVisible ? 'Hide remaining nodes' : 'Show remaining nodes';
}

async function toggleCityActivities() {
    if (!cityMap) return;
    cityActivitiesVisible = !cityActivitiesVisible;
    const btn = document.getElementById('city-activities-btn');

    if (!cityActivitiesVisible) {
        if (cityActivityLayer) cityActivityLayer.removeFrom(cityMap);
        if (btn) btn.textContent = 'Show my activities';
        return;
    }

    if (btn) btn.textContent = 'Hide my activities';

    // Build layer group on first show
    if (!cityActivityLayer) {
        const polylines = await loadPolylines();
        const renderer = L.canvas();
        const layers = [];
        polylines.forEach((encoded, i) => {
            if (!encoded) return;
            const slim = currentSlim[i];
            if (!slim) return;
            const points = decodePolyline(encoded);
            if (!points.length) return;
            const layer = L.polyline(points, { color: '#29B6F6', weight: 1.5, opacity: 0.6, renderer });
            layer.bindPopup(buildActivityPopup(slim), { className: 'activity-popup' });
            layer.on('mouseover', function () { this.setStyle({ opacity: 0.95, weight: 3 }); });
            layer.on('mouseout',  function () { this.setStyle({ opacity: 0.6, weight: 1.5 }); });
            layers.push(layer);
        });
        cityActivityLayer = L.layerGroup(layers);
    }

    cityActivityLayer.addTo(cityMap);
}

async function resetCityData() {
    if (!confirm('Clear cached road network data? OSM data will be re-fetched on next open.')) return;
    localStorage.removeItem(`city_hunter_${ACTIVE_CITY}`);
    cityMapInitialized = false;
    cityNodeLayer = null;
    cityActivityLayer = null;
    cityNodesVisible = false;
    cityActivitiesVisible = false;
    if (cityMap) { cityMap.remove(); cityMap = null; }
    dbg('City road cache cleared. Reopen City Hunter to re-fetch from OSM.');
}

function setCityStatus(msg) {
    const el = document.getElementById('city-status');
    if (el) el.textContent = msg;
}

// ── Tile Hunter ───────────────────────────────────────────────────────────────
//
// Uses OpenStreetMap zoom-level 14 tiles — the same grid as Strava/VeloViewer.
// At 40°N (Colorado) each tile is ~1.5 km × ~1.5 km (~0.9 mi).
// Tile keys are stored as "x,y" integer pairs in the z14 tile coordinate system.

const TILE_ZOOM = 14;

// lat/lng → z14 tile [x, y]
function latLngToTileXY(lat, lng) {
    const z = TILE_ZOOM;
    const x = Math.floor((lng + 180) / 360 * Math.pow(2, z));
    const latRad = lat * Math.PI / 180;
    const y = Math.floor((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * Math.pow(2, z));
    return [x, y];
}

// z14 tile [x, y] → NW corner lat/lng
function tileXYToLatLng(x, y) {
    const z = TILE_ZOOM;
    const n = Math.pow(2, z);
    const lng = x / n * 360 - 180;
    const latRad = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n)));
    return [latRad * 180 / Math.PI, lng];
}

let tileMap = null;
let tileMapInitialized = false;
let visitedTiles = new Set();   // "x,y" z14 tile coordinate strings
let tileProcessedIds = new Set();
let tileClusterMap      = null; // tile key → size of its connected cluster
let tileSquareMap       = null; // tile key → dp_br: largest square with tile as bottom-right
let tileSquareMembership = null;// tile key → largest square tile actually belongs to
let tileMaxCluster = 0;
let tileMaxSquare  = 0;
let tileGridLayer  = null;
let tileMapIsDark  = true;      // tracks active basemap so route overlay + gridlines contrast
let tileRouteLayers = [];       // route polylines kept for basemap-change restyling

const SQUARE_THRESHOLD = 10;   // only highlight squares ≥ this size

function toggleTileMap() {
    const section = document.getElementById('tile-section');
    const btn = document.getElementById('tile-toggle-btn');
    if (!section) return;
    const opening = section.style.display === 'none';
    section.style.display = opening ? 'block' : 'none';
    if (btn) btn.textContent = opening ? 'Hide map' : 'Show map';
    if (opening && !tileMapInitialized) {
        initOnce('tile', initTileMap);
    } else if (opening && tileMap) {
        setTimeout(() => tileMap.invalidateSize(), 50);
    }
}

async function initTileMap() {
    setTileStatus('Loading saved tile data…');
    dbg('Tile map: loading saved data…');

    let saved;
    try {
        saved = await fetch(`${WORKER_URL}/tiles/all`).then(r => r.json());
    } catch (err) {
        dbg(`Tile load error: ${err.message}`);
        setTileStatus('Failed to load tile data.');
        return;
    }

    visitedTiles      = new Set((saved.tiles        || []).filter(Boolean));
    tileProcessedIds  = new Set((saved.processedIds || []).filter(Boolean));
    dbg(`Tile cache: ${visitedTiles.size} tiles, ${tileProcessedIds.size} processed activities`);

    const unprocessed = currentSlim.filter(a => a.i && a.p && !tileProcessedIds.has(a.i));
    dbg(`Tile detection: ${unprocessed.length} new activities to process`);

    if (unprocessed.length > 0) {
        const newTiles = await detectTilesAsync(unprocessed);
        newTiles.forEach(t => visitedTiles.add(t));
        unprocessed.forEach(a => tileProcessedIds.add(a.i));
        dbg(`Tile detection done: +${newTiles.size} new tiles (${visitedTiles.size} total)`);
        await saveTilesToWorker();
    }

    tileMap = L.map('tile-map', {
        tap: false,  // avoid Leaflet's synthetic-click delay, which breaks the fullscreen gesture on mobile
        fullscreenControl: true,
        fullscreenControlOptions: { position: 'topleft' },
    });

    // Center on the largest square; if tied, pick the one with the most recent
    // activity. The app's map is a phone-sized viewport, so the website's zoom
    // levels frame little more than the square itself — start wider there so the
    // surrounding cluster is visible without pinching out first.
    const squareCenter = findMaxSquareCenter();
    if (squareCenter) {
        tileMap.setView(squareCenter, isAppPage() ? 9 : 12);
    } else {
        tileMap.setView([38, -96], isAppPage() ? 4 : 6);
    }

    tileMapIsDark = true;  // setupStravaBasemaps defaults to the dark basemap
    setupStravaBasemaps(tileMap, {
        onThemeChange: (isDark) => { tileMapIsDark = isDark; restyleTileMapTheme(); },
    });
    new LocationControl().addTo(tileMap);

    setTileStatus('Computing clusters & squares…');
    await new Promise(r => setTimeout(r, 0));
    computeTileStats();

    new TileHunterLayer(visitedTiles).addTo(tileMap);
    toggleTileGrid(true);  // gridlines on by default

    // Click any visited tile → show cluster + square info. A tap on a route
    // opens that activity's popup instead (RouteCanvas marks the event); this
    // used to open over it and replace it straight away.
    tileMap.on('click', e => {
        if (e.originalEvent && e.originalEvent._routeHit) return;
        const [tx, ty] = latLngToTileXY(e.latlng.lat, e.latlng.lng);
        const key = `${tx},${ty}`;
        if (!visitedTiles.has(key)) return;
        const cluster = tileClusterMap ? tileClusterMap.get(key) : '?';
        const square  = largestSquareContaining(tx, ty);
        L.popup({ className: 'activity-popup' })
            .setLatLng(e.latlng)
            .setContent(`<div class="activity-popup-inner">
                <div class="activity-popup-type" style="color:#4CAF50">z14 Tile ${tx}, ${ty}</div>
                <div class="activity-popup-name">Cluster: <strong>${cluster.toLocaleString()}</strong> tiles</div>
                <div class="activity-popup-date">Square: <strong>${square}×${square}</strong> (your max: ${tileMaxSquare}×${tileMaxSquare})</div>
            </div>`)
            .openOn(tileMap);
    });

    setTileStatus('Loading activity routes…');
    tileRouteLayers = await addPolylineOverlay(tileMap, { color: routeOverlayColor(tileMapIsDark), interactive: true });

    renderTileStats();
    tileMapInitialized = true;
    setTileStatus('');
    dbg(`Tile map rendered: ${visitedTiles.size} tiles, max cluster ${tileMaxCluster}, max square ${tileMaxSquare}×${tileMaxSquare}`);
}

// ── Tile detection ────────────────────────────────────────────────────────────

// Sample a segment every SAMPLE_M metres and collect the z14 tile for each sample.
// Strava z14 tiles are ~1500 m wide, so 200 m sampling never misses a crossed tile.
// Simpler and more reliable than a Mercator-space DDA.
const TILE_SAMPLE_M = 200;

function addSegmentTiles(lat1, lng1, lat2, lng2, tileSet) {
    const d = metresApart(lat1, lng1, lat2, lng2);
    const steps = Math.max(1, Math.ceil(d / TILE_SAMPLE_M));
    for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const lat = lat1 + (lat2 - lat1) * t;
        const lng = lng1 + (lng2 - lng1) * t;
        const [tx, ty] = latLngToTileXY(lat, lng);
        tileSet.add(`${tx},${ty}`);
    }
}

// worker.js runs a port of this after every sync (detectTiles): change both together.
async function detectTilesAsync(activities) {
    const newTiles = new Set();
    for (let i = 0; i < activities.length; i++) {
        if (i % 25 === 0) {
            setTileStatus(`Detecting tiles… ${i} / ${activities.length}`);
            await new Promise(r => setTimeout(r, 0));
        }
        if (!activities[i].p) continue;
        const points = decodePolyline(activities[i].p);
        for (let j = 0; j < points.length; j++) {
            const [lat, lng] = points[j];
            const [tx, ty] = latLngToTileXY(lat, lng);
            newTiles.add(`${tx},${ty}`);
            if (j > 0) {
                const [prevLat, prevLng] = points[j - 1];
                addSegmentTiles(prevLat, prevLng, lat, lng, newTiles);
            }
        }
    }
    return newTiles;
}

// ── Tile canvas layer ─────────────────────────────────────────────────────────
//
// Renders visited tiles as filled rectangles on a canvas element in Leaflet's
// overlayPane. Canvas is repositioned via DomUtil.setPosition after each
// moveend (same pattern as Leaflet's own SVG renderer) so it stays aligned
// with the basemap during smooth panning. Like the World Travel map's
// overlays, the canvas reaches half a screen past every edge, so a drag or a
// zoom out shows tiles there instead of a blank border until the redraw.
// (Every zoom ends with a moveend, so zoomend needs no redraw of its own.)

const TILE_CANVAS_PAD = 0.5;  // × the map's larger side, on every edge

// Size and place an overlay canvas over the view plus TILE_CANVAS_PAD; returns
// the container point of the canvas's top-left corner and its size.
function placeTileCanvas(map, canvas, follow) {
    const size = map.getSize();
    const pad = Math.round(Math.max(size.x, size.y) * TILE_CANVAS_PAD);
    const origin = L.point(-pad, -pad);
    L.DomUtil.setPosition(canvas, map.containerPointToLayerPoint(origin));
    follow.drawn();
    canvas.width  = size.x + pad * 2;
    canvas.height = size.y + pad * 2;
    return { origin, w: canvas.width, h: canvas.height };
}

const TileHunterLayer = L.Layer.extend({
    initialize(tileKeys) {
        // Parse once — array of [tileX, tileY] z14 integer pairs
        this._tiles = [...tileKeys].map(k => k.split(',').map(Number));
    },
    onAdd(map) {
        this._map = map;
        this._canvas = document.createElement('canvas');
        this._canvas.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none';
        map.getPanes().overlayPane.appendChild(this._canvas);
        map.on('moveend resize', this._redraw, this);
        // Scale with the map while it zooms (js/fluid-zoom.js); redrawn at the end.
        this._follow = new L.ZoomFollower(this._canvas).addTo(map);
        this._redraw();
    },
    onRemove(map) {
        this._canvas.remove();
        map.off('moveend resize', this._redraw, this);
        this._follow.remove();
    },
    _redraw() {
        const map = this._map;
        const { origin, w, h } = placeTileCanvas(map, this._canvas, this._follow);

        const ctx = this._canvas.getContext('2d');

        // Bucket tiles into five visual tiers (drawn lowest → highest priority)
        const buckets = { isolated: [], cluster: [], maxCluster: [], square: [], maxSquare: [] };

        for (const [tx, ty] of this._tiles) {
            const key = `${tx},${ty}`;
            const membership   = tileSquareMembership ? (tileSquareMembership.get(key) || 0) : 0;
            const clusterSize  = tileClusterMap       ? (tileClusterMap.get(key)        || 1) : 1;

            const isClusterTile = tileClusterMap && tileClusterMap.has(key);

            if      (membership >= tileMaxSquare && tileMaxSquare >= SQUARE_THRESHOLD)
                buckets.maxSquare.push([tx, ty]);
            else if (membership >= SQUARE_THRESHOLD)
                buckets.square.push([tx, ty]);
            else if (isClusterTile && clusterSize === tileMaxCluster)
                buckets.maxCluster.push([tx, ty]);
            else if (isClusterTile)
                buckets.cluster.push([tx, ty]);
            else
                buckets.isolated.push([tx, ty]);
        }

        const COLORS = {
            isolated:   'rgba(244, 67,  54,  0.55)',  // red        — lone tile
            cluster:    'rgba(129, 199, 132, 0.60)',  // light green — connected cluster
            maxCluster: 'rgba(46,  125, 50,  0.80)',  // dark green  — largest cluster
            square:     'rgba(100, 181, 246, 0.65)',  // light blue  — square ≥10×10
            maxSquare:  'rgba(21,  101, 192, 0.85)',  // dark blue   — max square
        };

        const drawRect = (tx, ty) => {
            const [nwLat, nwLng] = tileXYToLatLng(tx,     ty);
            const [seLat, seLng] = tileXYToLatLng(tx + 1, ty + 1);
            const nw = map.latLngToContainerPoint([nwLat, nwLng]).subtract(origin);
            const se = map.latLngToContainerPoint([seLat, seLng]).subtract(origin);
            const px = Math.min(nw.x, se.x);
            const py = Math.min(nw.y, se.y);
            const pw = Math.max(Math.abs(se.x - nw.x), 1);
            const ph = Math.max(Math.abs(se.y - nw.y), 1);
            if (px + pw < 0 || py + ph < 0 || px > w || py > h) return;
            ctx.fillRect(px, py, pw, ph);
        };

        for (const [tier, color] of Object.entries(COLORS)) {
            ctx.fillStyle = color;
            buckets[tier].forEach(([tx, ty]) => drawRect(tx, ty));
        }
    },
});

// ── Cluster & Square analysis ─────────────────────────────────────────────────

// A tile is a "cluster tile" only if all four cardinal neighbors are also visited.
// BFS then finds connected components among those interior tiles.
function computeClusters(tileSet) {
    // Step 1: qualify — must have all 4 neighbors visited
    const interior = new Set();
    for (const key of tileSet) {
        const [x, y] = key.split(',').map(Number);
        if (tileSet.has(`${x},${y-1}`) && tileSet.has(`${x},${y+1}`) &&
            tileSet.has(`${x-1},${y}`) && tileSet.has(`${x+1},${y}`)) {
            interior.add(key);
        }
    }

    // Step 2: BFS over interior tiles to find connected components
    const clusterOf = new Map(); // key → cluster size
    for (const key of interior) {
        if (clusterOf.has(key)) continue;
        const queue = [key];
        clusterOf.set(key, 0);
        let head = 0;
        while (head < queue.length) {
            const curr = queue[head++];
            const [x, y] = curr.split(',').map(Number);
            for (const nb of [`${x+1},${y}`, `${x-1},${y}`, `${x},${y+1}`, `${x},${y-1}`]) {
                if (interior.has(nb) && !clusterOf.has(nb)) {
                    clusterOf.set(nb, 0);
                    queue.push(nb);
                }
            }
        }
        const size = queue.length;
        for (const k of queue) clusterOf.set(k, size);
    }
    return clusterOf;
}

// Sparse DP for largest all-visited N×N square, processing tiles in (y, x) order
// so that dp[x-1,y], dp[x,y-1], dp[x-1,y-1] are always ready when we reach (x,y).
// dp[key] = N means (x,y) is the bottom-right of a fully-visited N×N square.
function computeSquares(tileSet) {
    const dp = new Map();
    const sorted = [...tileSet]
        .map(k => k.split(',').map(Number))
        .sort((a, b) => a[1] !== b[1] ? a[1] - b[1] : a[0] - b[0]);

    for (const [x, y] of sorted) {
        const left    = dp.get(`${x-1},${y}`)   || 0;
        const top     = dp.get(`${x},${y-1}`)   || 0;
        const topLeft = dp.get(`${x-1},${y-1}`) || 0;
        dp.set(`${x},${y}`, Math.min(left, top, topLeft) + 1);
    }
    return dp;
}

function computeTileStats() {
    tileClusterMap = computeClusters(visitedTiles);
    tileSquareMap  = computeSquares(visitedTiles);

    tileMaxCluster = 0;
    for (const v of tileClusterMap.values()) if (v > tileMaxCluster) tileMaxCluster = v;

    tileMaxSquare = 0;
    for (const v of tileSquareMap.values())  if (v > tileMaxSquare)  tileMaxSquare  = v;

    tileSquareMembership = new Map();
    if (tileMaxSquare < SQUARE_THRESHOLD) {
        dbg(`Tile stats: max cluster ${tileMaxCluster} tiles, max square ${tileMaxSquare}×${tileMaxSquare} (none ≥${SQUARE_THRESHOLD})`);
        return;
    }

    // tile → most recent activity date that started in it — used only as the
    // final tiebreak ("most recently achieved") between otherwise-equal squares.
    const tileLatestDate = new Map();
    for (const a of currentSlim) {
        if (!a.l || !a.d) continue;
        const [tx, ty] = latLngToTileXY(a.l[0], a.l[1]);
        const k = `${tx},${ty}`;
        const cur = tileLatestDate.get(k);
        if (!cur || a.d > cur) tileLatestDate.set(k, a.d);
    }

    // Build one candidate square per bottom-right corner whose largest all-visited
    // square is ≥ threshold (top-left = corner − size + 1). Score each so we can
    // pick a NON-overlapping set and never stack concentric/overlapping squares:
    //   1. bigger size wins (an 11×11 beats an overlapping 10×10)
    //   2. then most visited tiles ringing it (closest to growing a level)
    //   3. then most recently ridden
    const candidates = [];
    for (const [key, dp] of tileSquareMap) {
        if (dp < SQUARE_THRESHOLD) continue;
        const [bx, by] = key.split(',').map(Number);
        const x0 = bx - dp + 1, y0 = by - dp + 1;
        let perim = 0, recency = '';
        for (let x = x0 - 1; x <= x0 + dp; x++) {
            for (let y = y0 - 1; y <= y0 + dp; y++) {
                const inside = x >= x0 && x <= x0 + dp - 1 && y >= y0 && y <= y0 + dp - 1;
                if (inside) {
                    const d = tileLatestDate.get(`${x},${y}`);
                    if (d && d > recency) recency = d;
                } else if (visitedTiles.has(`${x},${y}`)) {
                    perim++;   // visited tile in the surrounding ring
                }
            }
        }
        candidates.push({ x0, y0, size: dp, perim, recency });
    }

    candidates.sort((a, b) =>
        b.size - a.size ||
        b.perim - a.perim ||
        (b.recency > a.recency ? 1 : b.recency < a.recency ? -1 : 0)
    );

    // Greedy placement: take each candidate in priority order, but only if it
    // doesn't overlap a square already placed. Winners' tiles get a membership =
    // their size (drives the blue / dark-blue coloring); everything else falls
    // through to cluster / tile coloring, so no two squares are ever overlaid.
    const placed = new Set();
    for (const c of candidates) {
        let overlaps = false;
        outer: for (let dx = 0; dx < c.size; dx++) {
            for (let dy = 0; dy < c.size; dy++) {
                if (placed.has(`${c.x0 + dx},${c.y0 + dy}`)) { overlaps = true; break outer; }
            }
        }
        if (overlaps) continue;
        for (let dx = 0; dx < c.size; dx++) {
            for (let dy = 0; dy < c.size; dy++) {
                const tk = `${c.x0 + dx},${c.y0 + dy}`;
                placed.add(tk);
                tileSquareMembership.set(tk, c.size);
            }
        }
    }

    dbg(`Tile stats: max cluster ${tileMaxCluster} tiles, max square ${tileMaxSquare}×${tileMaxSquare}, ${candidates.length} square candidates placed non-overlapping`);
}

// Find the center of the largest square. If multiple squares share the max size,
// pick the one containing the most recent activity start point.
function findMaxSquareCenter() {
    if (!tileSquareMap || tileMaxSquare < 1) return null;

    // Collect all bottom-right corners of max-size squares
    const brCorners = [];
    for (const [key, dp] of tileSquareMap) {
        if (dp === tileMaxSquare) brCorners.push(key);
    }
    if (!brCorners.length) return null;

    let bestCorner = brCorners[0];

    if (brCorners.length > 1) {
        // For each max square, find the most recent activity whose start tile is inside it
        let bestDate = '';
        for (const corner of brCorners) {
            const [bx, by] = corner.split(',').map(Number);
            const squareTiles = new Set();
            for (let dx = 0; dx < tileMaxSquare; dx++) {
                for (let dy = 0; dy < tileMaxSquare; dy++) {
                    squareTiles.add(`${bx - dx},${by - dy}`);
                }
            }
            // Find most recent activity starting inside this square
            for (const a of currentSlim) {
                if (!a.l || !a.d) continue;
                const [tx, ty] = latLngToTileXY(a.l[0], a.l[1]);
                if (squareTiles.has(`${tx},${ty}`) && a.d > bestDate) {
                    bestDate = a.d;
                    bestCorner = corner;
                }
            }
        }
    }

    // Compute center of the chosen square
    const [bx, by] = bestCorner.split(',').map(Number);
    const topLeftX = bx - tileMaxSquare + 1;
    const topLeftY = by - tileMaxSquare + 1;
    const [nwLat, nwLng] = tileXYToLatLng(topLeftX, topLeftY);
    const [seLat, seLng] = tileXYToLatLng(bx + 1, by + 1);
    return [(nwLat + seLat) / 2, (nwLng + seLng) / 2];
}

// On-demand: find the largest square tile (tx,ty) is actually part of.
// Checks every possible bottom-right offset up to tileMaxSquare — fast at click time.
function largestSquareContaining(tx, ty) {
    if (!tileSquareMap) return 1;
    let best = 1;
    for (let i = 0; i <= tileMaxSquare; i++) {
        for (let j = 0; j <= tileMaxSquare; j++) {
            const dp = tileSquareMap.get(`${tx + i},${ty + j}`) || 0;
            // The square of size dp ending at (tx+i, ty+j) contains (tx,ty)
            // iff dp > i  (extends left enough) AND dp > j (extends up enough)
            if (dp > i && dp > j) best = Math.max(best, dp);
        }
    }
    return best;
}

// ── Tile grid layer ───────────────────────────────────────────────────────────
// Draws z14 tile boundary lines. Only renders when tiles are ≥ 8 px wide on
// screen (map zoom ≥ ~11); otherwise the lines would be sub-pixel noise.

const TileGridLayer = L.Layer.extend({
    onAdd(map) {
        this._map = map;
        this._canvas = document.createElement('canvas');
        this._canvas.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none';
        map.getPanes().overlayPane.appendChild(this._canvas);
        map.on('moveend resize', this._redraw, this);
        // Scale with the map while it zooms (js/fluid-zoom.js); redrawn at the end.
        this._follow = new L.ZoomFollower(this._canvas).addTo(map);
        this._redraw();
    },
    onRemove(map) {
        this._canvas.remove();
        map.off('moveend resize', this._redraw, this);
        this._follow.remove();
    },
    _redraw() {
        const map  = this._map;
        const { origin, w, h } = placeTileCanvas(map, this._canvas, this._follow);

        // Tile pixel size at current zoom — skip if too small to see
        const tilePx = 256 * Math.pow(2, map.getZoom() - TILE_ZOOM);
        if (tilePx < 8) return;

        const ctx = this._canvas.getContext('2d');
        ctx.strokeStyle = tileMapIsDark ? 'rgba(255,255,255,0.25)' : 'rgba(0,0,0,0.3)';
        ctx.lineWidth   = 0.5;

        const nwView = map.containerPointToLatLng(origin);
        const seView = map.containerPointToLatLng(origin.add([w, h]));
        const [xMin, yMin] = latLngToTileXY(nwView.lat, nwView.lng);
        const [xMax, yMax] = latLngToTileXY(seView.lat, seView.lng);

        ctx.beginPath();
        for (let x = xMin; x <= xMax + 1; x++) {
            const [lat, lng] = tileXYToLatLng(x, yMin);
            const pt = map.latLngToContainerPoint([lat, lng]).subtract(origin);
            ctx.moveTo(pt.x, 0);
            ctx.lineTo(pt.x, h);
        }
        for (let y = yMin; y <= yMax + 1; y++) {
            const [lat, lng] = tileXYToLatLng(xMin, y);
            const pt = map.latLngToContainerPoint([lat, lng]).subtract(origin);
            ctx.moveTo(0, pt.y);
            ctx.lineTo(w, pt.y);
        }
        ctx.stroke();
    },
});

// Swap the white route overlay → dark and redraw gridlines when the basemap
// switches dark↔light. Tile fills (red/green/blue) contrast on either.
function restyleTileMapTheme() {
    const c = routeOverlayColor(tileMapIsDark);
    tileRouteLayers.forEach(l => l.setStyle({ color: c }));
    if (tileGridLayer && tileGridLayer._map) tileGridLayer._redraw();
}

function toggleTileGrid(show) {
    if (!tileMap) return;
    if (show) {
        if (!tileGridLayer) tileGridLayer = new TileGridLayer();
        tileGridLayer.addTo(tileMap);
    } else {
        if (tileGridLayer) tileGridLayer.removeFrom(tileMap);
    }
}

// ── Tile persistence ──────────────────────────────────────────────────────────

function renderTileStats() {
    const el = document.getElementById('tile-stats-bar');
    if (!el) return;
    el.innerHTML = `
        <div class="county-stat-item">
            <span class="county-stat-number">${visitedTiles.size.toLocaleString()}</span>
            <span class="county-stat-label">Tiles Visited</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${tileMaxCluster.toLocaleString()}</span>
            <span class="county-stat-label">Max Cluster</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${tileMaxSquare}×${tileMaxSquare}</span>
            <span class="county-stat-label">Max Square</span>
        </div>
        <div class="stats-bar-actions" style="flex-direction:column;align-items:flex-end">
            <label style="display:flex;align-items:center;gap:6px;font-size:0.8rem;color:rgba(255,255,255,0.55);cursor:pointer;white-space:nowrap">
                <input type="checkbox" id="tile-grid-checkbox" checked onchange="toggleTileGrid(this.checked)" style="cursor:pointer;accent-color:var(--primary-color)">
                Gridlines
            </label>
            <div class="map-legend" style="margin:0">
                <span class="map-legend-item"><span class="map-legend-dot" style="background:rgba(244,67,54,0.8)"></span>Tile</span>
                <span class="map-legend-item"><span class="map-legend-dot" style="background:rgba(129,199,132,0.85)"></span>Cluster</span>
                <span class="map-legend-item"><span class="map-legend-dot" style="background:rgba(46,125,50,0.95)"></span>Max cluster</span>
                <span class="map-legend-item"><span class="map-legend-dot" style="background:rgba(100,181,246,0.85)"></span>Square ≥${SQUARE_THRESHOLD}×${SQUARE_THRESHOLD}</span>
                <span class="map-legend-item"><span class="map-legend-dot" style="background:rgba(21,101,192,0.95)"></span>Max square</span>
            </div>
        </div>`;
}

async function saveTilesToWorker() {
    try {
        // The worker's /summary reports max cluster / square; computing them
        // here (already needed for the map) saves it doing so on every read.
        let maxCluster = 0, maxSquare = 0;
        for (const v of computeClusters(visitedTiles).values()) if (v > maxCluster) maxCluster = v;
        for (const v of computeSquares(visitedTiles).values())  if (v > maxSquare)  maxSquare  = v;
        const res = await savePost('/tiles/save', {
            tiles: [...visitedTiles],
            processedIds: [...tileProcessedIds],
            stats: { visited: visitedTiles.size, maxCluster, maxSquare },
        });
        if (!res) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        dbg(`Tile data saved: ${data.tiles} tiles`);
    } catch (err) {
        dbg(`Tile save failed: ${err.message}`);
    }
}

async function resetTileData() {
    if (!confirm('Clear all tile detection data? Forces full re-detection on next open.')) return;
    try {
        await adminPost('/tiles/reset');
        tileMapInitialized = false;
        visitedTiles.clear();
        tileProcessedIds.clear();
        tileClusterMap       = null;
        tileSquareMap        = null;
        tileSquareMembership = null;
        tileMaxCluster = 0;
        tileMaxSquare  = 0;
        tileGridLayer  = null;
        if (tileMap) { tileMap.remove(); tileMap = null; }
        dbg('Tile data reset. Reopen Tile Hunter to re-detect.');
    } catch (err) {
        dbg(`Tile reset failed: ${err.message}`);
    }
}

function setTileStatus(msg) {
    const el = document.getElementById('tile-status');
    if (el) el.textContent = msg;
}

// ── Basemap switcher ──────────────────────────────────────────────────────────
//
// Every hunter map gets the same Dark / OSM / OpenStreetMap (Greyscale) /
// OpenTopoMap / OpenCycleMap / Outdoors set with a Leaflet layer control. Dark
// is the default so green and gold feature fills contrast well; users can
// flip to a topo or cycling style when they want road / trail context. Pass
// `overlays` to merge feature toggles into the same control (e.g. Park
// Hunter's Federal Lands / State Parks). Returns the layer references so
// callers can hook baselayerchange.
//
// `onThemeChange(isDark)` is invoked whenever the basemap switches, so callers
// can restyle "not yet reached" features (faint white reads on the dark
// basemap but vanishes on the light ones — see faint* helpers below).
function setupStravaBasemaps(map, { overlays = null, onThemeChange = null } = {}) {
    // CARTO stamps keyless raster tiles with an "API KEY REQUIRED" watermark.
    // Like TF_KEY below this is a public tile key (browser requests carry it);
    // js/us-ecoregions.js has its own copy.
    const CARTO_KEY = 'cb1_43mc_1_257b4a4d0d9625f587e00261';
    // Cache-buster for CARTO tiles: some browsers / CDN edges held tiles from an
    // older CARTO style (grey water instead of slate), so the map showed random
    // tile-sized grey squares. Bump it if mixed tiles turn up again.
    const CARTO_TILES_V = 2;
    const darkLayer = L.tileLayer(`https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png?key=${CARTO_KEY}&v=${CARTO_TILES_V}`, {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>',
        subdomains: 'abcd', maxZoom: 19,
    });
    const osmLayer = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
        maxZoom: 19,
    });
    const greyscaleLayer = L.tileLayer(`https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png?key=${CARTO_KEY}&v=${CARTO_TILES_V}`, {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions">CARTO</a>',
        subdomains: 'abcd', maxZoom: 19,
    });
    const topoLayer = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
        attribution: 'Map data: &copy; OSM contributors, SRTM | Style: &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
        maxZoom: 17,
    });
    const TF_KEY = 'bc2ceac04cab454da559aaacefe3582f';
    const cycleLayer = L.tileLayer(`https://tile.thunderforest.com/cycle/{z}/{x}/{y}.png?apikey=${TF_KEY}`, {
        attribution: 'Maps &copy; <a href="https://www.thunderforest.com/">Thunderforest</a>, Data &copy; OSM contributors',
        maxZoom: 22,
    });
    const outdoorsLayer = L.tileLayer(`https://tile.thunderforest.com/outdoors/{z}/{x}/{y}.png?apikey=${TF_KEY}`, {
        attribution: 'Maps &copy; <a href="https://www.thunderforest.com/">Thunderforest</a>, Data &copy; OSM contributors',
        maxZoom: 22,
    });

    darkLayer.addTo(map);

    L.control.layers({
        'Dark (default)':          darkLayer,
        'OpenStreetMap':           osmLayer,
        'OpenStreetMap (Greyscale)': greyscaleLayer,
        'OpenTopoMap':              topoLayer,
        'OpenCycleMap':             cycleLayer,
        'Outdoors':                 outdoorsLayer,
    }, overlays, { position: 'topright', collapsed: true }).addTo(map);

    if (onThemeChange) {
        map.on('baselayerchange', (e) => onThemeChange(e.layer === darkLayer));
    }

    fixFullscreenSizing(map);

    return { darkLayer, osmLayer, greyscaleLayer, topoLayer, cycleLayer, outdoorsLayer };
}

// Leaflet caches its container size and only refreshes it on a window `resize`
// event. Entering fullscreen resizes the *element*, not the window: in a desktop
// browser the vanishing browser chrome fires a window resize anyway, but inside
// the app's Android WebView nothing does, so Leaflet keeps the pre-fullscreen
// height. Everything sized from map.getSize() — the tile-loading bounds and the
// Tile Hunter / gridline canvases, which are re-sized on every moveend — then
// stays short, and the bottom strip of the map goes blank and re-blanks on each
// pan. Recompute explicitly on fullscreen change; the extra delayed passes catch
// the WebView reporting its final height a frame or two after the event.
function fixFullscreenSizing(map) {
    map.on('enterFullscreen exitFullscreen', () => {
        const refresh = () => map.invalidateSize();
        refresh();
        setTimeout(refresh, 200);
        setTimeout(refresh, 600);
    });
}

// Styling for "not yet reached" features (unvisited parks/metros, un-summited
// peaks, un-climbed passes). On the dark basemap a translucent white reads well;
// on the light basemaps it disappears, so we swap to translucent dark. Visited
// features keep their bright green/gold/amber fills, which contrast on either.
function faintStroke(isDark) { return isDark ? 'rgba(255,255,255,0.25)' : 'rgba(30,30,30,0.6)';  }
function faintFill(isDark)   { return isDark ? 'rgba(255,255,255,0.1)'  : 'rgba(30,30,30,0.3)';  }

// White activity-route / boundary lines read on the dark basemap but vanish on
// light tiles, so swap to near-black there. Used by the Tile and City maps,
// whose overlays are a fixed white (the Activity/County/Park/Metro overlays use
// per-activity-type colours that already contrast on either basemap).
function routeOverlayColor(isDark) { return isDark ? '#ffffff' : '#1a1a1a'; }

// Activity-map routes are thin & semi-transparent so many of them layer nicely
// on the dark basemap; on light tiles they wash out, so make them bolder and
// more opaque there to keep the routes legible.
function routeBaseOpacity(isDark) { return isDark ? 0.55 : 0.85; }
function routeBaseWeight(isDark)  { return isDark ? 1.5  : 2.2;  }

// Polygon wash for unvisited geoJSON features (Park / Metro). Faint fill plus a
// slightly heavier outline on light maps so the boundary stays legible.
function faintPolyStyle(isDark) {
    return isDark
        ? { fillColor: '#ffffff', fillOpacity: 0.07, color: 'rgba(255,255,255,0.15)', weight: 0.4 }
        : { fillColor: '#1e1e1e', fillOpacity: 0.10, color: 'rgba(30,30,30,0.5)',     weight: 0.6 };
}

// ── Location Control ──────────────────────────────────────────────────────────
//
// Custom Leaflet control for real-time location tracking. Renders a crosshair
// button on the topright of any map. Clicking it opens a small panel with:
//   • "Current location" — fly the map to the user's GPS position
//   • "Show my location" — toggle a live dot that refreshes every 10 seconds
//     (every 5 seconds in the phone app, where it's used on the move)
//
// Each map gets its own instance; state and intervals are fully self-contained
// and are cleaned up when the map is destroyed.

const LocationControl = L.Control.extend({
    options: { position: 'topright' },

    onAdd(map) {
        this._map     = map;
        this._watching  = false;
        this._marker    = null;
        this._ring      = null;   // accuracy circle
        this._intervalId = null;

        const wrap = L.DomUtil.create('div', 'leaflet-bar leaflet-control loc-control');
        L.DomEvent.disableClickPropagation(wrap);
        L.DomEvent.disableScrollPropagation(wrap);

        // ── Main button ──
        this._btn = L.DomUtil.create('a', 'loc-btn', wrap);
        this._btn.href  = '#';
        this._btn.title = 'My location';
        this._btn.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none"
            stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="3"/>
            <line x1="12" y1="2"  x2="12" y2="7"/>
            <line x1="12" y1="17" x2="12" y2="22"/>
            <line x1="2"  y1="12" x2="7"  y2="12"/>
            <line x1="17" y1="12" x2="22" y2="12"/>
        </svg>`;
        L.DomEvent.on(this._btn, 'click', e => {
            L.DomEvent.preventDefault(e);
            this._panel.hidden = !this._panel.hidden;
        });

        // ── Dropdown panel ──
        this._panel = L.DomUtil.create('div', 'loc-panel', wrap);
        this._panel.hidden = true;

        // "Current location" button
        const gotoBtn = L.DomUtil.create('button', 'loc-panel-item', this._panel);
        gotoBtn.innerHTML = '<span class="loc-icon">⊕</span> Current location';
        L.DomEvent.on(gotoBtn, 'click', () => {
            this._gotoLocation();
            this._panel.hidden = true;
        });

        L.DomUtil.create('div', 'loc-panel-divider', this._panel);

        // "Show my location" toggle
        const toggleRow = L.DomUtil.create('label', 'loc-panel-item loc-panel-toggle', this._panel);
        const toggleSpan = L.DomUtil.create('span', '', toggleRow);
        toggleSpan.textContent = 'Show my location';
        this._checkbox = L.DomUtil.create('input', 'loc-checkbox', toggleRow);
        this._checkbox.type = 'checkbox';
        L.DomEvent.on(this._checkbox, 'change', () => this._setTracking(this._checkbox.checked));

        // Close panel when map body is clicked
        map.on('click', () => { this._panel.hidden = true; });

        return wrap;
    },

    onRemove() {
        this._stopTracking();
    },

    _gotoLocation() {
        if (!navigator.geolocation) return;
        navigator.geolocation.getCurrentPosition(
            pos => this._map.setView([pos.coords.latitude, pos.coords.longitude],
                                      Math.max(this._map.getZoom(), 16)),
            err => dbg(`Location error: ${err.message}`)
        );
    },

    _setTracking(enabled) {
        if (enabled) this._startTracking(); else this._stopTracking();
    },

    _startTracking() {
        if (this._watching) return;
        this._watching = true;
        this._refreshMs = isAppPage() ? 5000 : 10000;
        this._updateLocation();
        this._intervalId = setInterval(() => this._updateLocation(), this._refreshMs);
    },

    _stopTracking() {
        this._watching = false;
        clearInterval(this._intervalId);
        this._intervalId = null;
        if (this._marker) { this._marker.remove(); this._marker = null; }
        if (this._ring)   { this._ring.remove();   this._ring   = null; }
        if (this._checkbox) this._checkbox.checked = false;
    },

    _updateLocation() {
        // A slow GPS fix can outlast the refresh interval; skip a tick rather
        // than stack requests.
        if (!this._watching || this._pending || !navigator.geolocation) return;
        this._pending = true;
        navigator.geolocation.getCurrentPosition(pos => {
            this._pending = false;
            if (!this._watching) return;
            const { latitude: lat, longitude: lng, accuracy } = pos.coords;
            if (this._marker) {
                this._marker.setLatLng([lat, lng]);
                this._ring.setLatLng([lat, lng]).setRadius(accuracy);
            } else {
                this._ring = L.circle([lat, lng], {
                    radius: accuracy,
                    color: '#29B6F6', fillColor: '#29B6F6',
                    fillOpacity: 0.10, weight: 1, interactive: false,
                }).addTo(this._map);
                this._marker = L.circleMarker([lat, lng], {
                    radius: 8,
                    color: '#fff', fillColor: '#29B6F6',
                    fillOpacity: 1, weight: 2.5, interactive: false,
                }).addTo(this._map);
            }
        },
        err => { this._pending = false; dbg(`Location update failed: ${err.message}`); },
        { enableHighAccuracy: true, timeout: 8000, maximumAge: this._refreshMs / 2 });
    },
});

// ── Trail Hunter ─────────────────────────────────────────────────────────────
//
// Region-based trail tracker: fetches OSM path/footway/track ways for a configured
// area and measures node-level coverage against your Strava polylines, using the
// same buildPointIndex / computeWayCompletion machinery as City Hunter.

// COTrex ArcGIS MapServer — Colorado's official trail database
const COTREX_URL = 'https://gis.colorado.gov/public/rest/services/OIT/Colorado_State_Basemap/MapServer/40/query';

const TRAIL_CONFIGS = {
    'boulder-county': {
        name: 'Boulder County, CO',
        bbox: [39.95, -105.67, 40.27, -105.06],
        center: [40.11, -105.36],
        zoom: 11,
        geoid: '08013',       // boundary from local counties-us.json
        trailFilter: "hiking='yes'",
    },
    'rmnp': {
        name: 'Rocky Mountain National Park',
        bbox: [40.15, -105.90, 40.60, -105.45],
        center: [40.38, -105.68],
        zoom: 11,
        boundaryName: 'Rocky Mountain National Park',
        boundaryType: 'protected_area',
        trailFilter: "hiking='yes'",
    },
};
let ACTIVE_TRAIL = 'boulder-county';

let trailMap = null;
let trailMapInitialized = false;
let trailInitGen = 0;           // bumped by each init start and each area switch; a stale init bails
let trailNodeLayers = [];      // [{group: L.layerGroup, surface}] — one per surface type
let trailActivityLayer = null;
let trailNodesVisible = false;
let trailActivitiesVisible = false;
let trailCompletedWays = [];   // full computed set, kept for filter re-renders
let trailWayLayers = [];       // [{layer, way}] — lets us show/hide without re-fetching
let trailMapIsDark = true;     // tracks active basemap so not-started trails + boundary contrast
let trailBoundaryLayers = [];  // boundary polylines kept for basemap-change restyling
const deactivatedTrailSurfaces = new Set();

function toggleTrailMap() {
    const section = document.getElementById('trail-section');
    const btn = document.getElementById('trail-toggle-btn');
    if (!section) return;
    const opening = section.style.display === 'none';
    section.style.display = opening ? 'block' : 'none';
    if (btn) btn.textContent = opening ? 'Hide map' : 'Show map';
    if (opening && !trailMapInitialized) {
        initTrailMap();
    } else if (opening && trailMap) {
        setTimeout(() => trailMap.invalidateSize(), 50);
    }
}

function switchTrail(trailKey) {
    if (!TRAIL_CONFIGS[trailKey] || trailKey === ACTIVE_TRAIL) return;
    ACTIVE_TRAIL = trailKey;
    trailInitGen++;  // an init still in flight for the old area is now stale
    if (trailMap) { trailMap.remove(); trailMap = null; }
    trailMapInitialized = false;
    trailNodeLayers = [];
    trailActivityLayer = null;
    trailNodesVisible = false;
    trailActivitiesVisible = false;
    trailCompletedWays = [];
    trailWayLayers = [];
    deactivatedTrailSurfaces.clear();
    const section = document.getElementById('trail-section');
    if (section && section.style.display !== 'none') initTrailMap();
}

async function initTrailMap() {
    // Same stale-init guard as initCityMap.
    const gen = ++trailInitGen;
    const trailKey = ACTIVE_TRAIL;
    const cfg = TRAIL_CONFIGS[trailKey];
    setTrailStatus('Loading trail network…');
    dbg(`Trail Hunter: initialising for ${cfg.name}`);

    let ways, polylines, boundarySegments;
    try {
        [ways, polylines, boundarySegments] = await Promise.all([
            fetchCOTrexTrails(cfg),
            loadPolylines(),
            fetchCityBoundary(cfg, `trail_boundary_${trailKey}`),
        ]);
    } catch (err) {
        if (gen !== trailInitGen) return;
        dbg(`Trail Hunter error: ${err.message}`);
        setTrailStatus('Failed to load trail data.');
        return;
    }
    if (gen !== trailInitGen) return;

    const boundaryPolygons = boundarySegments && boundarySegments.length
        ? assembleRings(boundarySegments) : [];

    if (boundaryPolygons.length) {
        const before = ways.length;
        ways = ways
            .map(way => ({
                ...way,
                coords: way.coords.filter(([lat, lng]) =>
                    boundaryPolygons.some(ring => pointInPolygon(lat, lng, ring))
                ),
            }))
            .filter(way => way.coords.length >= 2);
        dbg(`Trail boundary: clipped ${before - ways.length} ways outside limits (${ways.length} remain)`);
    }

    setTrailStatus('Analysing coverage…');
    await new Promise(r => setTimeout(r, 0));
    if (gen !== trailInitGen) return;

    const pointIndex = buildPointIndex(polylines);
    const completedWays = computeWayCompletion(ways, pointIndex);

    trailMap = L.map('trail-map', {
        tap: false,  // avoid Leaflet's synthetic-click delay, which breaks the fullscreen gesture on mobile
        fullscreenControl: true,
        fullscreenControlOptions: { position: 'topleft' },
    }).setView(cfg.center, cfg.zoom);

    trailMapIsDark = true;  // setupStravaBasemaps defaults to the dark basemap; renderTrailMap reads this
    setupStravaBasemaps(trailMap, {
        onThemeChange: (isDark) => { trailMapIsDark = isDark; restyleTrailMapTheme(); },
    });
    new LocationControl().addTo(trailMap);

    trailCompletedWays = completedWays;
    renderTrailMap(completedWays);
    renderTrailStats(completedWays);
    renderTrailSurfaceFilters();

    trailBoundaryLayers = [];
    if (boundaryPolygons.length) {
        boundaryPolygons.forEach(ring => {
            trailBoundaryLayers.push(L.polyline(ring, {
                color: routeOverlayColor(trailMapIsDark),
                weight: 3,
                opacity: 0.85,
                interactive: false,
            }).addTo(trailMap));
        });
        dbg(`Trail boundary: ${boundaryPolygons.length} polygon(s) drawn`);
    }

    trailMapInitialized = true;
    const done = completedWays.filter(w => w.pct === 1).length;
    setTrailStatus('');
    dbg(`Trail Hunter: ${done}/${completedWays.length} trails complete`);
    reportHunterProgress('trail', trailKey, cfg.name, completedWays);
}

// Fetch hiking trails from the COTrex ArcGIS MapServer, paginating 2 000 records
// at a time (server max). Coordinates are requested in WGS84 (outSR=4326) and
// arrive as [lng, lat] path arrays — flipped to [lat, lng] for Leaflet.
async function fetchCOTrexTrails(cfg) {
    const cacheKey = `trail_hunter_${ACTIVE_TRAIL}`;
    const TTL = 7 * 24 * 60 * 60 * 1000;

    const { entry: cached, fresh } = readTimedCache(cacheKey, TTL);
    if (cached && fresh) {
        dbg(`COTrex cache: ${cached.ways.length} trail segments from localStorage`);
        return cached.ways;
    }

    try {
        return await fetchCOTrexPages(cfg, cacheKey, cached ? 1 : 2);
    } catch (err) {
        if (!cached) throw err;
        dbg(`COTrex unavailable (${err.message}) — using cached copy (${cacheAgeText(cached.ts)}, ${cached.ways.length} segments)`);
        return cached.ways;
    }
}

async function fetchCOTrexPages(cfg, cacheKey, attempts) {
    const [south, west, north, east] = cfg.bbox;
    const PAGE = 2000;
    const ways = [];
    let offset = 0;

    while (true) {
        setTrailStatus(`Fetching trails from COTrex… ${ways.length} so far`);
        await new Promise(r => setTimeout(r, 0)); // yield to browser

        const params = new URLSearchParams({
            where:        cfg.trailFilter || '1=1',
            geometry:     `${west},${south},${east},${north}`,
            geometryType: 'esriGeometryEnvelope',
            inSR:         '4326',
            spatialRel:   'esriSpatialRelIntersects',
            outFields:    'name,type,surface',
            outSR:        '4326',
            returnGeometry: 'true',
            resultOffset:      String(offset),
            resultRecordCount: String(PAGE),
            f: 'json',
        });

        let data;
        for (let attempt = 1; ; attempt++) {
            try {
                data = await fetchWithTimeout(`${COTREX_URL}?${params}`, {}, 45000);
                if (data.error) throw new Error(data.error.message);
                break;
            } catch (e) {
                if (attempt >= attempts) throw new Error(`COTrex fetch failed: ${e.message}`);
                dbg(`COTrex page at offset ${offset} failed (${e.message}) — retrying in 10s`);
                setTrailStatus('COTrex is busy — retrying in 10s…');
                await new Promise(r => setTimeout(r, 10000));
            }
        }

        for (const f of (data.features || [])) {
            const { name = '', type = 'trail', surface = '' } = f.attributes || {};
            for (const path of (f.geometry?.paths || [])) {
                if (path.length < 2) continue;
                ways.push({
                    id:      `${f.attributes?.OBJECTID ?? offset}_${ways.length}`,
                    name,
                    highway: type,
                    surface: surface.trim(),
                    // ArcGIS returns [lng, lat] — convert to Leaflet's [lat, lng]
                    coords:  path.map(([lng, lat]) => [lat, lng]),
                });
            }
        }

        if (!data.exceededTransferLimit) break;
        offset += PAGE;
    }

    dbg(`COTrex: ${ways.length} trail segments fetched`);
    try { localStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), ways })); } catch {}
    return ways;
}

// Recolour not-started trails + boundary lines when the basemap switches
// dark↔light. Complete (green) / partial (orange) segments contrast on either.
function restyleTrailMapTheme() {
    const faint = wayColor(0, trailMapIsDark);
    trailWayLayers.forEach(({ visibleLayer, hitLayer, way }) => {
        if (way.pct === 0) {
            visibleLayer.setStyle({ color: faint });
            hitLayer.setStyle({ color: faint });
        }
    });
    const bc = routeOverlayColor(trailMapIsDark);
    trailBoundaryLayers.forEach(l => l.setStyle({ color: bc }));
}

function renderTrailMap(completedWays) {
    const renderer = L.canvas();
    const markersBySurface = {};  // surface → [L.circleMarker, ...]
    trailWayLayers = [];

    completedWays.forEach(way => {
        const color       = wayColor(way.pct, trailMapIsDark);
        const complete    = way.pct === 1;
        const baseOpacity = way.pct === 0 ? 0.35 : 0.9;
        const baseWeight  = complete ? 3 : 2;

        // Thin visible line — non-interactive
        const visibleLayer = L.polyline(way.coords, {
            color, weight: baseWeight, opacity: baseOpacity, interactive: false,
        }).addTo(trailMap);

        // Wide transparent hit target — easy to tap on mobile
        const hitLayer = L.polyline(way.coords, {
            color, weight: 20, opacity: 0.001,
        }).addTo(trailMap);

        const pctLabel = (way.pct * 100).toFixed(0) + '%';
        const nameHtml = way.name
            ? escHtml(way.name)
            : `<em style="opacity:0.6">${escHtml(way.highway)}</em>`;
        const surfaceNote = way.surface ? ` · ${escHtml(way.surface)}` : '';
        // Fixed readable heading colour so a not-started trail's dark-grey line
        // colour doesn't vanish against the always-dark popup background.
        const headColor = way.pct === 0 ? '#bbb' : color;
        hitLayer.bindPopup(`
            <div class="activity-popup-inner">
                <div class="activity-popup-type" style="color:${headColor}">${escHtml(way.highway)}${surfaceNote}</div>
                <div class="activity-popup-name">${nameHtml}</div>
                <div class="activity-popup-date">${pctLabel} complete · ${way.visited} / ${way.total} nodes</div>
            </div>`, { className: 'activity-popup' });
        hitLayer.on('mouseover', function () {
            if (!deactivatedTrailSurfaces.has(way.surface)) visibleLayer.setStyle({ opacity: 1, weight: baseWeight + 1.5 });
        });
        hitLayer.on('mouseout', function () {
            if (!deactivatedTrailSurfaces.has(way.surface)) visibleLayer.setStyle({ opacity: baseOpacity, weight: baseWeight });
        });

        trailWayLayers.push({ visibleLayer, hitLayer, way, baseOpacity, baseWeight });

        // Collect unvisited nodes grouped by surface for filtered visibility
        const surface = way.surface || '';
        if (!markersBySurface[surface]) markersBySurface[surface] = [];
        way.coords.forEach((coord, idx) => {
            if (!way.visitedFlags[idx]) {
                markersBySurface[surface].push(L.circleMarker(coord, {
                    radius: 3,
                    color: '#FF4444',
                    fillColor: '#FF4444',
                    fillOpacity: 0.85,
                    weight: 0,
                    renderer,
                    interactive: false,
                }));
            }
        });
    });

    trailNodeLayers = Object.entries(markersBySurface).map(([surface, markers]) => ({
        group: L.layerGroup(markers),
        surface,
    }));
}

function renderTrailStats(completedWays) {
    const el = document.getElementById('trail-stats-bar');
    if (!el) return;
    const total        = completedWays.length;
    const done         = completedWays.filter(w => w.pct === 1).length;
    const partial      = completedWays.filter(w => w.pct > 0 && w.pct < 1).length;
    const totalNodes   = completedWays.reduce((s, w) => s + w.total,   0);
    const visitedNodes = completedWays.reduce((s, w) => s + w.visited, 0);
    const pct = totalNodes > 0 ? (visitedNodes / totalNodes * 100).toFixed(1) : '0.0';

    el.innerHTML = `
        <div class="county-stat-item">
            <span class="county-stat-number">${done.toLocaleString()}</span>
            <span class="county-stat-label">Complete</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${partial.toLocaleString()}</span>
            <span class="county-stat-label">Partial</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${total.toLocaleString()}</span>
            <span class="county-stat-label">Total Trails</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${pct}%</span>
            <span class="county-stat-label">Node Coverage</span>
        </div>
        <div class="stats-bar-actions">
            <button class="cache-refresh-btn" id="trail-nodes-btn" onclick="toggleTrailNodes()">
                Show remaining nodes
            </button>
            <button class="cache-refresh-btn" id="trail-activities-btn" onclick="toggleTrailActivities()">
                Show my activities
            </button>
        </div>`;
}

function renderTrailSurfaceFilters() {
    const el = document.getElementById('trail-surface-filters');
    if (!el || !trailCompletedWays.length) return;

    const surfaceCounts = {};
    trailCompletedWays.forEach(w => {
        const s = w.surface || '';
        surfaceCounts[s] = (surfaceCounts[s] || 0) + 1;
    });

    const surfaces = Object.keys(surfaceCounts).sort((a, b) => {
        if (!a) return 1; if (!b) return -1;
        return a.localeCompare(b);
    });
    if (surfaces.length <= 1) { el.innerHTML = ''; return; }

    const pills = surfaces.map(s => {
        const active = !deactivatedTrailSurfaces.has(s);
        const label  = escHtml(s || '(unknown)');
        return `<button class="filter-pill${active ? ' active' : ''}" onclick="toggleTrailSurface('${escHtml(s.replace(/\\/g, '\\\\').replace(/'/g, "\\'"))}')">${label} <span class="filter-pill-count">${surfaceCounts[s]}</span></button>`;
    }).join('');

    el.innerHTML = `
        <div style="margin-bottom:8px;font-size:0.72rem;color:rgba(255,255,255,0.35);text-transform:uppercase;letter-spacing:0.05em">Surface filter</div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
            <button class="filter-all-btn" onclick="setAllTrailSurfaces(true)">All</button>
            <button class="filter-all-btn" onclick="setAllTrailSurfaces(false)">None</button>
            <div class="filter-pills">${pills}</div>
        </div>`;
}

function toggleTrailSurface(surface) {
    if (deactivatedTrailSurfaces.has(surface)) {
        deactivatedTrailSurfaces.delete(surface);
    } else {
        deactivatedTrailSurfaces.add(surface);
    }
    applyTrailSurfaceFilter();
}

function setAllTrailSurfaces(enabled) {
    if (enabled) {
        deactivatedTrailSurfaces.clear();
    } else {
        trailCompletedWays.forEach(w => deactivatedTrailSurfaces.add(w.surface || ''));
    }
    applyTrailSurfaceFilter();
}

function applyTrailSurfaceFilter() {
    trailWayLayers.forEach(({ visibleLayer, hitLayer, way, baseOpacity }) => {
        const hidden = deactivatedTrailSurfaces.has(way.surface || '');
        visibleLayer.setStyle({ opacity: hidden ? 0 : baseOpacity });
        hitLayer.setStyle({ opacity: hidden ? 0 : 0.001 });
    });

    applyTrailNodeVisibility(); // keep node overlay in sync with surface filter

    const visibleWays = trailCompletedWays.filter(w => !deactivatedTrailSurfaces.has(w.surface || ''));
    renderTrailStats(visibleWays);
    renderTrailSurfaceFilters(); // re-render pills to update active state
}

function toggleTrailNodes() {
    if (!trailMap || !trailNodeLayers.length) return;
    trailNodesVisible = !trailNodesVisible;
    applyTrailNodeVisibility();
    const btn = document.getElementById('trail-nodes-btn');
    if (btn) btn.textContent = trailNodesVisible ? 'Hide remaining nodes' : 'Show remaining nodes';
}

// Show node groups that are both globally visible and not surface-filtered out.
function applyTrailNodeVisibility() {
    trailNodeLayers.forEach(({ group, surface }) => {
        const surfaceActive = !deactivatedTrailSurfaces.has(surface);
        if (trailNodesVisible && surfaceActive) {
            group.addTo(trailMap);
        } else {
            group.removeFrom(trailMap);
        }
    });
}

async function toggleTrailActivities() {
    if (!trailMap) return;
    trailActivitiesVisible = !trailActivitiesVisible;
    const btn = document.getElementById('trail-activities-btn');

    if (!trailActivitiesVisible) {
        if (trailActivityLayer) trailActivityLayer.removeFrom(trailMap);
        if (btn) btn.textContent = 'Show my activities';
        return;
    }

    if (btn) btn.textContent = 'Hide my activities';

    if (!trailActivityLayer) {
        const polylines = await loadPolylines();
        const renderer = L.canvas();
        const layers = [];
        polylines.forEach((encoded, i) => {
            if (!encoded) return;
            const slim = currentSlim[i];
            if (!slim) return;
            const points = decodePolyline(encoded);
            if (!points.length) return;
            const layer = L.polyline(points, { color: '#29B6F6', weight: 1.5, opacity: 0.6, renderer });
            layer.bindPopup(buildActivityPopup(slim), { className: 'activity-popup' });
            layer.on('mouseover', function () { this.setStyle({ opacity: 0.95, weight: 3 }); });
            layer.on('mouseout',  function () { this.setStyle({ opacity: 0.6, weight: 1.5 }); });
            layers.push(layer);
        });
        trailActivityLayer = L.layerGroup(layers);
    }

    trailActivityLayer.addTo(trailMap);
}

async function resetTrailData() {
    if (!confirm('Clear cached trail network data? It will be re-fetched from COTrex on next open.')) return;
    localStorage.removeItem(`trail_hunter_${ACTIVE_TRAIL}`);
    trailMapInitialized = false;
    trailNodeLayers = [];
    trailActivityLayer = null;
    trailNodesVisible = false;
    trailActivitiesVisible = false;
    trailCompletedWays = [];
    trailWayLayers = [];
    deactivatedTrailSurfaces.clear();
    if (trailMap) { trailMap.remove(); trailMap = null; }
    dbg('Trail cache cleared. Reopen Trail Hunter to re-fetch from COTrex.');
}

function setTrailStatus(msg) {
    const el = document.getElementById('trail-status');
    if (el) el.textContent = msg;
}

// ── Mountain Hunter ───────────────────────────────────────────────────────────
//
// Detects mountain summits reached by decoding activity polylines and checking
// proximity (≤300 m) against OSM natural=peak nodes fetched from Overpass.
// Elevation gain stats come directly from the `e` field in slim activity data.

// Every way up counts as a summit: on foot, on skis, or by bike (Mount Blue
// Sky's road, a drive-up high point's lane). AlpineSki is excluded as
// chairlift-assisted, VirtualRide because its track is a game world.
const FOOT_ACTIVITY_TYPES = ['Run', 'TrailRun', 'Hike', 'Walk', 'Snowshoe', 'BackcountrySki', 'NordicSki', 'Mountaineering', 'RockClimbing'];
const SUMMIT_RIDE_TYPES = ['Ride', 'GravelRide', 'MountainBikeRide', 'EBikeRide', 'EMountainBikeRide'];
const MOUNTAIN_ACTIVITY_TYPES = new Set([...FOOT_ACTIVITY_TYPES, ...SUMMIT_RIDE_TYPES]);
const ELEVATION_ACTIVITY_TYPES = new Set(['Run', 'TrailRun', 'Hike', 'Walk', 'Snowshoe', 'BackcountrySki', 'NordicSki', 'Mountaineering', 'RockClimbing']);
const SUMMIT_RADIUS_M = 50;
// Hysteresis for lap counting: must be beyond this larger radius to be
// considered "really left" the summit zone. Without it, GPS noise + ordinary
// wandering near a peak causes one real lap to register as 2-3 entries.
const LAP_EXIT_RADIUS_M = 750;
// In edit mode, peaks within this radius (but outside SUMMIT_RADIUS_M)
// are flagged as 'near misses' so the user can manually verify whether
// imperfect OSM peak coordinates are hiding a real summit.
const NEAR_MISS_RADIUS_M = 100;
// OSM peaks barely change; a long TTL keeps the weekly-ish refresh of every
// cell from re-querying Overpass for areas it answered last month.
const MOUNTAIN_PEAK_CACHE_TTL = 30 * 24 * 60 * 60 * 1000;
// A complete cell load is stamped with this version. Cells saved before it
// (7-day TTL, unmarked partial loads back-dated against it) count as stale
// once, so a partly loaded cell can't pass for a fresh one under the new TTL.
const PEAK_CELL_VERSION = 2;
const MOUNTAIN_FAIL_CACHE_TTL = 60 * 60 * 1000;  // skip failed cells for 1 hour

let mountainPeaks = [];          // [{id, name, lat, lng, ele}]  — from OSM
let mountainVisits = new Map();  // peakId → [{actId, actName, actType, date}]
let summitProcessedIds = new Set();  // activity IDs already scanned for summits
let summitScannedCells = {};     // cellKey → peak count the processed activities were scanned against
let mountainCellCounts = {};     // cellKey → peak count loaded this run
let summitScannedHikers = [];    // hiker summit ids the processed activities were scanned against
let hiddenPeakIds = new Set();   // OSM peak IDs the user has marked as sub-peaks (filtered from displays)
let mountainEditMode = false;    // when true, tables expose hide buttons + clickable peak names
let nearMissPeaks = new Map();   // peakId → [{actId, actName, date, distance}] — within 100m but not summited
let nearMissComputed = false;    // lazy compute on first edit-mode entry
const mountainMapFilters = { summited: true, nearMiss: true, unvisited: true };
let mountainSummitedLayer = null;
let mountainNearMissLayer = null;
let mountainUnvisitedLayer = null;
let mountainMapInstance = null;
let mountainMapInitialized = false;
let mountainMapIsDark = true;   // tracks active basemap so un-summited peak markers contrast
let mountainHunterReady = false;
let mountainRescanQueued = false;   // a call that arrived during a run; honoured when the run ends
let mountainHunterRunning = false;  // concurrency guard — only one run at a time

function mToFt(m) { return Math.round(m * 3.28084); }

function haversineM(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const φ1 = lat1 * Math.PI / 180, φ2 = lat2 * Math.PI / 180;
    const dφ = (lat2 - lat1) * Math.PI / 180;
    const dλ = (lng2 - lng1) * Math.PI / 180;
    const a = Math.sin(dφ / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(dλ / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
}

// Closest distance from peak P to the line segment between polyline vertices A and B.
// Strava's summary_polyline is heavily simplified, so a long segment can pass within
// metres of a peak even when neither endpoint is close. Locally-flat projection at P's
// latitude is plenty accurate for the small distances (sub-km) we care about.
function pointToSegmentM(pLat, pLng, aLat, aLng, bLat, bLng) {
    const mPerDegLat = 111000;
    const mPerDegLng = 111000 * Math.cos(pLat * Math.PI / 180);
    // Project A and B into local metres with P at the origin
    const ax = (aLng - pLng) * mPerDegLng, ay = (aLat - pLat) * mPerDegLat;
    const bx = (bLng - pLng) * mPerDegLng, by = (bLat - pLat) * mPerDegLat;
    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(ax, ay);
    // Parametric position of the perpendicular foot, clamped to [0,1] for a segment
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lenSq));
    const cx = ax + t * dx, cy = ay + t * dy;
    return Math.hypot(cx, cy);
}

function toggleMountainMap() {
    const section = document.getElementById('mountain-map-section');
    const btn = document.getElementById('mountain-toggle-btn');
    if (!section) return;
    const opening = section.style.display === 'none';
    section.style.display = opening ? 'block' : 'none';
    if (btn) btn.textContent = opening ? 'Hide map' : 'Show map';
    if (opening && !mountainMapInitialized) {
        renderMountainMap();
    } else if (opening && mountainMapInstance) {
        setTimeout(() => mountainMapInstance.invalidateSize(), 50);
    }
}

// ── Peak cache (server-backed) ───────────────────────────────────────────────
// Peaks are cached per 5° cell in CloudFlare KV via the worker.
// On load we fetch the full cache; only cells that are missing or expired
// trigger an Overpass request.  Results are saved back to KV so subsequent
// page loads are instant.

let peakCellCache = {};  // cellKey → { peaks: [...], ts }
// Whether peakCellCache / the summit cache hold what the server has. A page that
// couldn't load them must never save, or its near-empty copy replaces the
// server's (one such save wiped 166 peak cells); the worker refuses such saves too.
let peakCacheLoaded = false;
let summitCacheLoaded = false;
let summitSavedPeaks = 0;   // summited peaks the worker holds; a save above it fires 'jgsummits'

async function loadPeakCache() {
    for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) await new Promise(r => setTimeout(r, 3000));
        try {
            const res = await fetch(`${WORKER_URL}/peaks/all`);
            if (res.ok) {
                const data = await res.json();
                peakCellCache = data.cells || {};
                peakCacheLoaded = true;
                dbg(`Peak cache: ${Object.keys(peakCellCache).length} cells from server`);
                return;
            }
            dbg(`Peak cache: server answered HTTP ${res.status}`);
        } catch (err) {
            dbg(`Peak cache: load failed — ${err.message}`);
        }
    }
    dbg('Peak cache: server unavailable — starting empty, and not saving this visit');
    if (!peakCacheLoaded) peakCellCache = {};
}

async function loadSummitCache() {
    try {
        const res = await fetch(`${WORKER_URL}/summits/all`);
        if (res.ok) {
            const data = await res.json();
            // Rebuild mountainVisits Map from saved object
            mountainVisits = new Map();
            for (const [peakId, pvs] of Object.entries(data.visits || {})) {
                mountainVisits.set(Number(peakId), pvs);
            }
            summitProcessedIds = new Set(data.processedIds || []);
            summitScannedCells = data.cells || {};
            summitScannedHikers = data.hikers || [];
            summitCacheLoaded = true;
            summitSavedPeaks = mountainVisits.size;
            dbg(`Summit cache: ${mountainVisits.size} peaks, ${summitProcessedIds.size} processed activities`);
            return true;
        }
    } catch {}
    dbg('Summit cache: server unavailable — starting empty, and not saving this visit');
    return false;
}

async function loadHiddenPeaks() {
    try {
        const res = await fetch(`${WORKER_URL}/peaks/hidden/all`);
        if (res.ok) {
            const data = await res.json();
            hiddenPeakIds = new Set((data.ids || []).map(Number));
            dbg(`Hidden peaks: ${hiddenPeakIds.size} from server`);
            return true;
        }
    } catch {}
    return false;
}

async function saveHiddenPeaks() {
    try {
        const res = await adminPost('/peaks/hidden/save', { ids: [...hiddenPeakIds] });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        dbg(`Hidden peaks saved (${data.count})`);
    } catch (err) {
        dbg(`Warning: failed to save hidden peaks — ${err.message}`);
    }
}

async function saveSummitCache() {
    if (!summitCacheLoaded) {
        dbg('Summit cache: not saved — it never loaded from the server this visit');
        return;
    }
    try {
        // Convert Map to plain object for JSON serialization
        const visits = {};
        for (const [peakId, pvs] of mountainVisits) {
            visits[peakId] = pvs;
        }
        const res = await savePost('/summits/save', {
            visits,
            processedIds: [...summitProcessedIds],
            cells: summitScannedCells,
            hikers: summitScannedHikers,
            // Hiker summits aren't in the peak cell cache; /summits/peaks reads them here
            extraPeaks: mountainPeaks.filter(p => p.hiker)
                .map(({ id, name, lat, lng, ele }) => ({ id, name, lat, lng, ele })),
        });
        if (!res) return;
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        dbg(`Summit cache saved (${data.peaks} peaks)`);
        // New summits (e.g. a state high point) are new achievements: the
        // worker has dropped its cached feed, so the app's Home reloads it.
        if (data.peaks > summitSavedPeaks) document.dispatchEvent(new CustomEvent('jgsummits'));
        summitSavedPeaks = data.peaks;
    } catch (err) {
        dbg(`Warning: failed to save summit cache — ${err.message}`);
    }
}

async function savePeakCache() {
    if (!peakCacheLoaded) {
        dbg('Peak cache: not saved — it never loaded from the server this visit');
        return;
    }
    try {
        const res = await savePost('/peaks/save', { cells: peakCellCache });
        if (!res) return;
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
        dbg(`Peak cache saved to server (${data.cells} cells)`);
    } catch (err) {
        dbg(`Warning: failed to save peak cache — ${err.message}`);
    }
}

// Fetch peaks for a single top-level grid cell, through the server cache.
// Only top-level cells are cached on the server. Sub-cells from splitting are
// merged into the parent's cache entry, so we don't pollute the cache with
// thousands of micro-cells that wouldn't be reused on reload.
async function fetchPeaksForCell(cellKey, south, west, north, east, retry = false) {
    const cached = peakCellCache[cellKey];
    if (cached) {
        // `retry`: refresh's second try at a cell that failed minutes ago
        if (cached.failed && !retry && Date.now() - cached.ts < MOUNTAIN_FAIL_CACHE_TTL) {
            dbg(`Mountain peaks cell ${cellKey}: skipped (failed ${Math.round((Date.now() - cached.ts) / 60000)}m ago)`);
            return [];
        }
        if (!cached.failed && cellIsFresh(cached)) {
            dbg(`Mountain peaks cell ${cellKey}: ${cached.peaks.length} cached`);
            return cached.peaks;
        }
    }

    const { peaks, complete } = await fetchPeaksRegion(cellKey, south, west, north, east, 0);
    if (complete) {
        peakCellCache[cellKey] = { peaks, ts: Date.now(), v: PEAK_CELL_VERSION };
        return peaks;
    }

    // Some or all of the cell failed. Never cache that as a full 7-day result:
    // an expired copy is kept as is (wiping it would drop the cell's summits),
    // otherwise whatever loaded is kept. Either way ts is back-dated so the
    // cell is retried after MOUNTAIN_FAIL_CACHE_TTL, like a failed one.
    // A partial load is merged with the cached copy (each may hold quadrants
    // the other lacks) and marked partial so the next refresh fetches it first.
    const retryTs = Date.now() - MOUNTAIN_PEAK_CACHE_TTL + MOUNTAIN_FAIL_CACHE_TTL;
    const cachedPeaks = (cached && !cached.failed && cached.peaks) || [];
    if (cachedPeaks.length || peaks.length) {
        const ids = new Set(cachedPeaks.map(p => p.id));
        const merged = cachedPeaks.concat(peaks.filter(p => !ids.has(p.id)));
        dbg(`Mountain peaks cell ${cellKey}: only partly loaded — keeping ${merged.length} peaks (${cachedPeaks.length} cached, ${merged.length - cachedPeaks.length} new) until Overpass recovers`);
        peakCellCache[cellKey] = { peaks: merged, ts: retryTs, partial: true };
        return merged;
    }
    peakCellCache[cellKey] = { peaks: [], ts: Date.now(), failed: true };
    return [];
}

// Fetch peaks for a bbox via the worker's Overpass proxy — retries on 429/504
// (the worker races the mirrors), then splits into quadrants when the whole
// box keeps failing. `complete` is false if any part could not be fetched.
// Consecutive failed /peaks/fetch requests. Once it reaches the limit Overpass
// is treated as down for the rest of the refresh: every request left fails at
// once, instead of each cell grinding through retries and 16 sub-cells.
let overpassFailStreak = 0;
const OVERPASS_GIVE_UP_STREAK = 6;
// Overpass often refuses the worker (Cloudflare's shared egress IPs get rate
// limited) while answering the browser fine, so a failed /peaks/fetch is
// retried from the browser; once that works the rest of the refresh skips the
// worker. Same query and output as the worker's /peaks/fetch.
let peaksFromBrowser = false;

function peakOverpassQuery(s, w, n, e) {
    return `[out:json][timeout:50];(node["natural"="peak"]["ele"]["name"](${s},${w},${n},${e});node["natural"="volcano"]["ele"]["name"](${s},${w},${n},${e}););out body;`;
}

function peaksFromOverpass(elements) {
    return (elements || [])
        .filter(el => {
            const v = parseFloat(el.tags?.ele);
            const name = el.tags?.name || el.tags?.['name:en'] || '';
            return !isNaN(v) && v > 0 && name !== '' && name !== 'Unnamed Peak';
        })
        .map(el => ({
            id:   el.id,
            name: el.tags.name || el.tags['name:en'],
            lat:  el.lat,
            lng:  el.lon,
            ele:  parseFloat(el.tags.ele),
        }));
}

async function fetchPeaksFromBrowser(cellKey, south, west, north, east) {
    try {
        const data = await fetchOverpass(peakOverpassQuery(south, west, north, east),
            { label: `Mountain peaks cell ${cellKey}`, timeoutMs: 55000, rounds: 1 });
        return peaksFromOverpass(data.elements);
    } catch (err) {
        dbg(`Mountain peaks cell ${cellKey}: browser Overpass failed too — ${err.message}`);
        return null;
    }
}

async function fetchPeaksRegion(cellKey, south, west, north, east, depth) {
    if (overpassFailStreak >= OVERPASS_GIVE_UP_STREAK) return { peaks: [], complete: false };
    const workerUrl = `${WORKER_URL}/peaks/fetch?south=${south}&west=${west}&north=${north}&east=${east}`;
    const maxAttempts = depth === 0 ? 3 : 2;  // sub-cells get fewer retries since we'll split further if they fail

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (overpassFailStreak >= OVERPASS_GIVE_UP_STREAK) return { peaks: [], complete: false };
        if (attempt > 0) {
            const wait = attempt * 10000;  // 10s, 20s
            dbg(`Mountain peaks cell ${cellKey}: retry ${attempt} — waiting ${wait / 1000}s`);
            await new Promise(r => setTimeout(r, wait));
        }

        const sub = depth > 0 ? ` (sub-cell d${depth})` : '';
        if (!peaksFromBrowser) {
            try {
                const res = await fetch(workerUrl);
                const data = await res.json();
                if (res.ok && !data.failed) {
                    overpassFailStreak = 0;
                    dbg(`Mountain peaks cell ${cellKey}: ${data.peaks.length} peaks${sub}`);
                    return { peaks: data.peaks, complete: true };
                }
                dbg(`Mountain peaks cell ${cellKey}: worker returned failure${data.errors ? ` (${data.errors.join('; ')})` : ''} — trying from the browser`);
            } catch (err) {
                dbg(`Mountain peaks cell ${cellKey}: worker error — ${err.message} — trying from the browser`);
            }
        }

        const peaks = await fetchPeaksFromBrowser(cellKey, south, west, north, east);
        if (peaks) {
            overpassFailStreak = 0;
            if (!peaksFromBrowser) dbg('Mountain peaks: Overpass answers the browser — skipping the worker for the rest of this refresh');
            peaksFromBrowser = true;
            dbg(`Mountain peaks cell ${cellKey}: ${peaks.length} peaks from the browser${sub}`);
            return { peaks, complete: true };
        }
        overpassFailStreak++;
    }

    // All retries failed. If we still have splitting headroom, recurse into 4 quadrants.
    // Each split halves bbox dimensions, so depth 2 = 16 sub-cells each ~1/16 the original area.
    const MAX_DEPTH = 2;
    if (depth >= MAX_DEPTH || overpassFailStreak >= OVERPASS_GIVE_UP_STREAK) {
        dbg(`Mountain peaks cell ${cellKey}: all attempts failed at depth ${depth} — giving up`);
        return { peaks: [], complete: false };
    }

    const midLat = (south + north) / 2;
    const midLng = (west + east) / 2;
    dbg(`Mountain peaks cell ${cellKey}: splitting into 4 sub-cells (depth ${depth + 1})`);
    const quadrants = [
        { s: south,  w: west,   n: midLat, e: midLng },
        { s: south,  w: midLng, n: midLat, e: east   },
        { s: midLat, w: west,   n: north,  e: midLng },
        { s: midLat, w: midLng, n: north,  e: east   },
    ];
    const merged = [];
    const seen = new Set();
    let complete = true;
    for (const q of quadrants) {
        if (overpassFailStreak >= OVERPASS_GIVE_UP_STREAK) { complete = false; break; }
        await new Promise(r => setTimeout(r, 1500));  // small gap so we don't hammer Overpass
        const subKey = `${cellKey}/${q.s},${q.w}`;
        const sub = await fetchPeaksRegion(subKey, q.s, q.w, q.n, q.e, depth + 1);
        if (!sub.complete) complete = false;
        for (const p of sub.peaks) {
            if (!seen.has(p.id)) { seen.add(p.id); merged.push(p); }
        }
    }
    dbg(`Mountain peaks cell ${cellKey}: ${merged.length} peaks (merged from 4 sub-cells${complete ? '' : ', some failed'})`);
    return { peaks: merged, complete };
}

// Mountain Hunter's cells: the 2.5° grid cells any summit-type activity starts
// in or passes through. Every activity counts, however flat (a drive-up high
// point like Hoosier Hill is a short level walk) and however far it roams (a
// ride can top out 60 km from its start); flat cells hold few named peaks, so
// their queries are cheap, and the cache keeps them for a month. Returns null
// when there are none. Loads the server peak cache, so it's current afterwards.
async function planMountainCells(acts) {
    if (!acts.length) return null;

    // 2.5° (with 0.5° pad → 3.5° bbox query) keeps Overpass query work small
    // enough that even dense regions like Wyoming/Utah complete reliably.
    const cells = new Map(); // cellKey → {south, west, north, east}
    const climb = new Map(); // cellKey → most elevation gain of an activity there
    const addCell = (pLat, pLng, gain) => {
        const lat = Math.floor(pLat / 2.5) * 2.5;
        const lng = Math.floor(pLng / 2.5) * 2.5;
        const key = `${lat},${lng}`;
        if (!cells.has(key)) {
            // Add 0.5° pad on each side so peaks on cell edges aren't missed
            cells.set(key, { south: lat - 0.5, west: lng - 0.5, north: lat + 3.0, east: lng + 3.0 });
        }
        if (gain > (climb.get(key) || 0)) climb.set(key, gain);
    };
    for (const a of acts) {
        const gain = a.e || 0;
        addCell(a.l[0], a.l[1], gain);
        // The pad covers ~50 km past a cell's edge, so sampling the route is enough
        const points = a.p ? decodePolyline(a.p) : [];
        for (let i = 0; i < points.length; i += 10) addCell(points[i][0], points[i][1], gain);
    }

    await loadPeakCache();
    // Order: the cells where you've climbed most first, since that's where
    // summits are — a refresh can take hours on a bad Overpass day, and city
    // walks and flat roads rarely hold a summit. Only routine refreshes of cells
    // already complete under PEAK_CELL_VERSION wait until the end; among cells
    // that climbed alike, missing / failed / partial ones go first.
    const tier = key => {
        const c = peakCellCache[key];
        if (!c || c.failed || c.partial) return 0;
        return c.v !== PEAK_CELL_VERSION ? 1 : 2;
    };
    const stale = [...cells.keys()].filter(key => !cellIsFresh(peakCellCache[key]))
        .sort((a, b) => ((tier(a) === 2) - (tier(b) === 2))
            || ((climb.get(b) || 0) - (climb.get(a) || 0))
            || (tier(a) - tier(b)));
    dbg(`Mountain peaks: ${cells.size} cells (${cells.size - stale.length} cached, ${stale.length} need Overpass) for ${acts.length} activities`);
    return { cells, stale };
}

function cellIsFresh(c) {
    if (!c) return false;
    if (c.failed) return Date.now() - c.ts < MOUNTAIN_FAIL_CACHE_TTL;
    return c.v === PEAK_CELL_VERSION && Date.now() - c.ts < MOUNTAIN_PEAK_CACHE_TTL;
}

// Every peak the cell cache holds for these cells — expired copies included,
// since stale peaks beat none — plus the hiker summits. Records each cell's
// peak count for detectMountainSummits' re-scan check.
async function peaksFromCache(cells) {
    const allPeaks = [];
    const seenIds = new Set();
    mountainCellCounts = {};
    for (const key of cells.keys()) {
        const peaks = peakCellCache[key]?.peaks || [];
        mountainCellCounts[key] = peaks.length;
        for (const p of peaks) {
            if (!seenIds.has(p.id)) { seenIds.add(p.id); allPeaks.push(p); }
        }
    }
    const withHikers = await applyHikerSummits(allPeaks, [...cells.values()]);
    dbg(`Mountain peaks: ${withHikers.length} total across all cells`);
    return withHikers;
}

// Refetch stale cells from Overpass (through the worker). Runs after summits
// have been detected from the cache, so a slow or failing Overpass never holds
// up the results. A full refresh can take an hour on a bad Overpass day, so
// whenever cells have gained peaks it calls onGrown (re-scan + save summits)
// right after a checkpoint save, at most every RESCAN_INTERVAL_MS, and once at
// the end, instead of only when every cell is done.
const RESCAN_INTERVAL_MS = 2 * 60 * 1000;
// A run of failures is usually Overpass rate-limiting this connection after a
// few heavy queries (requests then fail instantly), so instead of giving up the
// refresh banks its summits, pauses until the limit clears and carries on. It
// gives up for this visit only after OVERPASS_MAX_PAUSES pauses in a row.
const OVERPASS_PAUSE_MS = 2 * 60 * 1000;
const OVERPASS_MAX_PAUSES = 6;
// Gap between cells; longer once the browser is querying Overpass itself, which
// is what gets rate limited (the worker's requests come from Cloudflare's IPs).
const CELL_GAP_MS = 2000;
const CELL_GAP_BROWSER_MS = 5000;

async function refreshStaleCells(cells, stale, onGrown) {
    overpassFailStreak = 0;
    peaksFromBrowser = false;
    let fetchedCount = 0, grownCount = 0, lastScan = Date.now();
    const rescan = async () => {
        if (!grownCount) return;
        dbg(`Mountain peaks: ${grownCount} cell(s) gained peaks from Overpass — re-scanning`);
        grownCount = 0;
        await onGrown();
        lastScan = Date.now();
    };
    const queue = [...stale];
    const requeued = new Set();
    let pauses = 0;
    for (let i = 0; i < queue.length; i++) {
        const cellKey = queue[i];
        if (overpassFailStreak >= OVERPASS_GIVE_UP_STREAK) {
            if (pauses >= OVERPASS_MAX_PAUSES) {
                dbg(`Mountain peaks: Overpass kept failing through ${pauses} pauses — skipping ${queue.length - i} remaining cell(s) until the next visit`);
                break;
            }
            pauses++;
            await savePeakCache();
            await rescan();
            dbg(`Mountain peaks: Overpass keeps failing (likely rate limiting) — pausing ${OVERPASS_PAUSE_MS / 60000} min, then continuing (pause ${pauses} of ${OVERPASS_MAX_PAUSES})`);
            setMountainStatus(`OpenStreetMap is rate-limiting — resuming in ${OVERPASS_PAUSE_MS / 60000} min (${queue.length - i} regions left)…`);
            await new Promise(r => setTimeout(r, OVERPASS_PAUSE_MS));
            overpassFailStreak = 0;
        }
        setMountainStatus(`Updating peaks from OpenStreetMap… region ${i + 1} of ${queue.length}`);
        if (fetchedCount > 0) await new Promise(r => setTimeout(r, peaksFromBrowser ? CELL_GAP_BROWSER_MS : CELL_GAP_MS));
        const before = peakCellCache[cellKey]?.peaks?.length || 0;
        const { south, west, north, east } = cells.get(cellKey);
        const peaks = await fetchPeaksForCell(cellKey, south, west, north, east, requeued.has(cellKey));
        if (peaks.length > before) grownCount++;
        if (overpassFailStreak === 0) pauses = 0;
        // A cell that didn't fully load (often the one that hit the rate limit)
        // gets one more try at the end of this refresh.
        const entry = peakCellCache[cellKey];
        if ((entry?.failed || entry?.partial) && !requeued.has(cellKey)) {
            requeued.add(cellKey);
            queue.push(cellKey);
        }
        fetchedCount++;
        // Checkpoint save every 5 new fetches so progress isn't lost if the page
        // closes. Summits are re-scanned only after a save, so /summits/peaks
        // never reports a summit whose peak isn't in the saved cell cache yet.
        if (fetchedCount % 5 === 0) {
            dbg(`Peak cache checkpoint: ${fetchedCount} new cells fetched — saving…`);
            await savePeakCache();
            if (Date.now() - lastScan >= RESCAN_INTERVAL_MS) await rescan();
        }
    }
    if (fetchedCount > 0) await savePeakCache();
    await rescan();
    setMountainStatus('');
}

// Hiker summits (/data/hiker-summits.json) stand in for official summits that
// hikers can't reach (Hallasan's closed west rim, Mauna Kea's sacred summit
// cone): reaching one counts as summiting the mountain. Each replaces the OSM
// peak(s) it names and is added wherever a loaded cell covers it. They are not
// stored in the peak cell cache (which stays pure Overpass data); the summit
// cache carries them instead (extraPeaks) so /summits/peaks can report them.
let hikerSummitsPromise = null;
function loadHikerSummits() {
    hikerSummitsPromise ??= fetch('/data/hiker-summits.json')
        .then(res => res.ok ? res.json() : [])
        .catch(() => []);
    return hikerSummitsPromise;
}

const HIKER_REPLACE_RADIUS_M = 3000;

async function applyHikerSummits(peaks, cellBoxes) {
    const hikers = (await loadHikerSummits()).filter(h =>
        cellBoxes.some(b => h.lat >= b.south && h.lat <= b.north && h.lng >= b.west && h.lng <= b.east));
    if (!hikers.length) return peaks;
    const norm = s => String(s || '').normalize('NFC').trim().toLowerCase();
    const replaced = p => hikers.some(h =>
        (h.replacesIds || []).includes(p.id) ||
        ((h.replacesNames || []).some(n => norm(n) === norm(p.name)) &&
            haversineM(p.lat, p.lng, h.lat, h.lng) <= HIKER_REPLACE_RADIUS_M));
    const kept = peaks.filter(p => !replaced(p));
    dbg(`Mountain peaks: ${hikers.length} hiker summit(s) added, ${peaks.length - kept.length} official summit(s) replaced`);
    return kept.concat(hikers.map(h => ({ id: h.id, name: h.name, lat: h.lat, lng: h.lng, ele: h.ele, hiker: true })));
}

// Let the page breathe during a long scan. setTimeout(0) is clamped to a second
// or more in a hidden tab (once a minute after a few minutes hidden), which
// turned a 10-second summit scan into hours; a MessageChannel message isn't
// timer-throttled.
function yieldToBrowser() {
    return new Promise(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => { channel.port1.close(); resolve(); };
        channel.port2.postMessage(null);
    });
}

async function detectMountainSummits(peaks) {
    // A cell holding more peaks than the processed activities were scanned
    // against (it failed or only partly loaded back then, or OSM gained peaks)
    // makes the processed set stale: activities over its new peaks would never
    // be re-checked. Force a full re-scan. This runs after loadSummitCache, so
    // it compares against the saved scan rather than an empty set on page load;
    // a summit cache saved before cell counts were recorded re-scans once.
    // Visits are dropped only for peaks loaded now (the re-scan rebuilds them),
    // so a cell that happens to be failing this run keeps its summits.
    // A hiker summit new since the last scan needs the same full re-scan.
    const grown = Object.keys(mountainCellCounts)
        .filter(key => mountainCellCounts[key] > (summitScannedCells[key] || 0));
    const hikerIds = peaks.filter(p => p.hiker).map(p => p.id);
    const newHikers = hikerIds.filter(id => !summitScannedHikers.includes(id));
    if ((grown.length || newHikers.length) && summitProcessedIds.size > 0) {
        dbg(`Summit detection: ${grown.length} cell(s) gained peaks, ${newHikers.length} new hiker summit(s) since the last scan${grown.length ? ` (${grown.slice(0, 5).join('; ')})` : ''} — full re-scan`);
        summitProcessedIds.clear();
        for (const peak of peaks) mountainVisits.delete(peak.id);
    }
    summitScannedCells = { ...mountainCellCounts };
    summitScannedHikers = hikerIds;

    // Only scan activities not already processed
    const allActs = currentSlim.filter(a => MOUNTAIN_ACTIVITY_TYPES.has(a.t) && a.p);
    const acts = allActs.filter(a => !summitProcessedIds.has(a.i));

    if (!acts.length && summitProcessedIds.size > 0) {
        dbg(`Summit detection: all ${allActs.length} activities already processed`);
        return mountainVisits;
    }
    if (!allActs.length || !peaks.length) return mountainVisits;

    dbg(`Summit detection: ${acts.length} new activities to scan (${summitProcessedIds.size} already done)`);

    // 0.5° grid index for fast candidate lookup
    const index = {};
    const peakById = new Map();
    for (const peak of peaks) {
        const key = `${Math.floor(peak.lat * 2)},${Math.floor(peak.lng * 2)}`;
        (index[key] = index[key] || []).push(peak);
        peakById.set(peak.id, peak);
    }

    for (let i = 0; i < acts.length; i++) {
        if (i % 25 === 0) {
            const pct = 50 + (i / acts.length) * 50;   // second 50% = scanning routes
            setMountainProgress(pct, `Scanning routes… ${i} of ${acts.length}`);
            await yieldToBrowser();
        }
        const act = acts[i];
        const points = decodePolyline(act.p);
        // Peaks the route is *currently* inside the radius of. Each time we
        // transition outside → inside counts as a new summit visit, so lap-style
        // activities (e.g. "5x Bennett") record one visit per lap.
        const inside = new Set();
        const lapCount = new Map();  // peakId → laps recorded so far for this act

        let prevLat = null, prevLng = null;
        for (let j = 0; j < points.length; j++) {
            const [lat, lng] = points[j];

            // First: any peaks we were inside of that we've now really left?
            // We use LAP_EXIT_RADIUS_M (larger than SUMMIT_RADIUS_M) so that
            // ordinary movement near the summit doesn't flap and over-count laps.
            for (const peakId of inside) {
                const peak = peakById.get(peakId);
                if (!peak || haversineM(lat, lng, peak.lat, peak.lng) > LAP_EXIT_RADIUS_M) {
                    inside.delete(peakId);
                }
            }

            // Then: nearby peaks the segment from the previous vertex to this
            // one comes within SUMMIT_RADIUS_M of. Segment-based (not just
            // vertex-based) so that long simplified-polyline jumps that pass
            // over a peak still register a summit.
            const gr = Math.floor(lat * 2);
            const gc = Math.floor(lng * 2);
            for (let dl = -1; dl <= 1; dl++) {
                for (let dk = -1; dk <= 1; dk++) {
                    const candidates = index[`${gr + dl},${gc + dk}`] || [];
                    for (const peak of candidates) {
                        if (inside.has(peak.id)) continue;
                        const d = (prevLat === null)
                            ? haversineM(lat, lng, peak.lat, peak.lng)
                            : pointToSegmentM(peak.lat, peak.lng, prevLat, prevLng, lat, lng);
                        if (d <= SUMMIT_RADIUS_M) {
                            inside.add(peak.id);
                            const lap = (lapCount.get(peak.id) || 0) + 1;
                            lapCount.set(peak.id, lap);
                            if (!mountainVisits.has(peak.id)) mountainVisits.set(peak.id, []);
                            mountainVisits.get(peak.id).push({
                                actId:   act.i,
                                actName: act.n || 'Untitled',
                                actType: act.t,
                                date:    act.d || '',
                                lap,
                            });
                        }
                    }
                }
            }
            prevLat = lat;
            prevLng = lng;
        }
        summitProcessedIds.add(act.i);
    }

    // Save updated summit data to server
    await saveSummitCache();

    return mountainVisits;
}

// Renders elevation gain stat immediately (no Overpass needed) plus placeholder peak stats
function renderMountainQuickStats() {
    const el = document.getElementById('mountain-stats-bar');
    if (!el) return;

    const topGain = currentSlim
        .filter(a => ELEVATION_ACTIVITY_TYPES.has(a.t) && (a.e || 0) > 0)
        .reduce((best, a) => (!best || a.e > best.e) ? a : best, null);

    el.innerHTML = `
        <div class="county-stat-item" id="mh-peaks-stat">
            <span class="county-stat-number">…</span>
            <span class="county-stat-label">Peaks Summited</span>
        </div>
        <div class="county-stat-item" id="mh-tallest-stat">
            <span class="county-stat-number">…</span>
            <span class="county-stat-label">Tallest Peak</span>
        </div>
        <div class="county-stat-item" id="mh-most-climbed-stat">
            <span class="county-stat-number">…</span>
            <span class="county-stat-label">Most Climbed</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${topGain ? mToFt(topGain.e).toLocaleString() + ' ft' : '—'}</span>
            <span class="county-stat-label">Most Elev. Gain${topGain
                ? `<br><span class="mh-sublabel">${escHtml(topGain.n || 'Untitled')}</span>`
                : ''}</span>
        </div>`;

    renderElevationLeaderboard();
}

function renderMountainStats() {
    if (!mountainHunterReady) return;

    let tallestPeak = null, mostClimbedPeak = null, mostClimbedCount = 0;
    let namedCount = 0;
    for (const [peakId, pvs] of mountainVisits) {
        const peak = mountainPeaks.find(p => p.id === peakId);
        if (!peak || !peak.name || hiddenPeakIds.has(peak.id)) continue;
        namedCount++;
        if (!tallestPeak || peak.ele > tallestPeak.ele) tallestPeak = peak;
        if (pvs.length > mostClimbedCount) { mostClimbedCount = pvs.length; mostClimbedPeak = peak; }
    }

    const peaksEl = document.getElementById('mh-peaks-stat');
    if (peaksEl) peaksEl.querySelector('.county-stat-number').textContent = namedCount;

    const tallestEl = document.getElementById('mh-tallest-stat');
    if (tallestEl && tallestPeak) {
        tallestEl.querySelector('.county-stat-number').textContent = mToFt(tallestPeak.ele).toLocaleString() + ' ft';
        tallestEl.querySelector('.county-stat-label').innerHTML =
            `Tallest Peak<br><span class="mh-sublabel">${escHtml(tallestPeak.name || 'Unnamed Peak')}</span>`;
    } else if (tallestEl) {
        tallestEl.querySelector('.county-stat-number').textContent = '—';
    }

    const mostEl = document.getElementById('mh-most-climbed-stat');
    if (mostEl && mostClimbedPeak) {
        mostEl.querySelector('.county-stat-number').textContent = mostClimbedCount + '×';
        mostEl.querySelector('.county-stat-label').innerHTML =
            `Most Climbed<br><span class="mh-sublabel">${escHtml(mostClimbedPeak.name || 'Unnamed Peak')}</span>`;
    } else if (mostEl) {
        mostEl.querySelector('.county-stat-number').textContent = '—';
    }

    renderMountainTable();
    renderRepeatSummitLeaderboard();
    renderHiddenPeaksList();
    renderNearMissList();
}

// Scans every foot activity for peaks that came within NEAR_MISS_RADIUS_M
// but never within SUMMIT_RADIUS_M. These are likely candidates where OSM
// peak coordinates are slightly off from the true summit. Lazily computed
// on first edit-mode entry; results live in memory only (no server round-trip).
function detectNearMisses() {
    nearMissPeaks = new Map();
    if (!mountainPeaks.length) return;

    // 0.5° spatial index — same approach as detectMountainSummits
    const index = {};
    for (const peak of mountainPeaks) {
        if (!peak.name) continue;
        const key = `${Math.floor(peak.lat * 2)},${Math.floor(peak.lng * 2)}`;
        (index[key] = index[key] || []).push(peak);
    }

    const allActs = currentSlim.filter(a => MOUNTAIN_ACTIVITY_TYPES.has(a.t) && a.p);
    for (const act of allActs) {
        const points = decodePolyline(act.p);
        const closestPerPeak = new Map();  // peakId → smallest segment distance for this activity

        let prevLat = null, prevLng = null;
        for (let j = 0; j < points.length; j++) {
            const [lat, lng] = points[j];
            const gr = Math.floor(lat * 2);
            const gc = Math.floor(lng * 2);
            for (let dl = -1; dl <= 1; dl++) {
                for (let dk = -1; dk <= 1; dk++) {
                    const candidates = index[`${gr + dl},${gc + dk}`] || [];
                    for (const peak of candidates) {
                        if (mountainVisits.has(peak.id)) continue;       // actually summited — not a near miss
                        const d = (prevLat === null)
                            ? haversineM(lat, lng, peak.lat, peak.lng)
                            : pointToSegmentM(peak.lat, peak.lng, prevLat, prevLng, lat, lng);
                        if (d > NEAR_MISS_RADIUS_M) continue;
                        const prev = closestPerPeak.get(peak.id);
                        if (prev === undefined || d < prev) closestPerPeak.set(peak.id, d);
                    }
                }
            }
            prevLat = lat;
            prevLng = lng;
        }

        // Record one near-miss entry per peak per activity (using the closest approach)
        for (const [peakId, d] of closestPerPeak) {
            if (!nearMissPeaks.has(peakId)) nearMissPeaks.set(peakId, []);
            nearMissPeaks.get(peakId).push({
                actId:    act.i,
                actName:  act.n || 'Untitled',
                actType:  act.t,
                date:     act.d || '',
                distance: Math.round(d),
            });
        }
    }
    dbg(`Near-miss detection: ${nearMissPeaks.size} peaks within ${NEAR_MISS_RADIUS_M}m but not summited`);
}

function toggleMountainEditMode() {
    // Owner-only: the button is hidden when logged out, and leaving edit mode
    // is always allowed (logout uses this to exit it).
    if (!mountainEditMode && !isLoggedIn()) return;
    mountainEditMode = !mountainEditMode;
    const section = document.querySelector('#mountain-stats-bar')?.closest('.section');
    if (section) section.classList.toggle('mountain-edit-active', mountainEditMode);
    const btn = document.getElementById('mountain-edit-btn');
    if (btn) {
        btn.textContent = mountainEditMode ? 'Done editing' : 'Edit peaks';
        btn.classList.toggle('active', mountainEditMode);
    }
    const hiddenSection = document.getElementById('mountain-hidden-section');
    if (hiddenSection) hiddenSection.style.display = mountainEditMode ? 'block' : 'none';
    const nearMissSection = document.getElementById('mountain-near-miss-section');
    if (nearMissSection) nearMissSection.style.display = mountainEditMode ? 'block' : 'none';
    const nearMissLegend = document.getElementById('mountain-near-miss-legend');
    if (nearMissLegend) nearMissLegend.style.display = mountainEditMode ? 'inline-flex' : 'none';

    if (mountainEditMode && !nearMissComputed) {
        detectNearMisses();
        nearMissComputed = true;
    }

    // Re-render the mountain map so near-miss markers appear/disappear
    if (mountainMapInstance) {
        mountainMapInstance.remove();
        mountainMapInstance = null;
        mountainMapInitialized = false;
        const mapSection = document.getElementById('mountain-map-section');
        if (mapSection && mapSection.style.display !== 'none') renderMountainMap();
    }

    renderMountainTable();
    renderRepeatSummitLeaderboard();
    renderHiddenPeaksList();
    renderNearMissList();
}

async function hidePeak(peakId) {
    hiddenPeakIds.add(Number(peakId));
    await saveHiddenPeaks();
    renderMountainStats();        // peak counts update
    renderMountainTable();
    renderRepeatSummitLeaderboard();
    renderHiddenPeaksList();
    renderNearMissList();
    if (mountainMapInstance) {
        mountainMapInstance.remove();
        mountainMapInstance = null;
        mountainMapInitialized = false;
        const section = document.getElementById('mountain-map-section');
        if (section && section.style.display !== 'none') renderMountainMap();
    }
}

async function unhidePeak(peakId) {
    hiddenPeakIds.delete(Number(peakId));
    await saveHiddenPeaks();
    renderMountainStats();
    renderMountainTable();
    renderRepeatSummitLeaderboard();
    renderHiddenPeaksList();
    renderNearMissList();
    if (mountainMapInstance) {
        mountainMapInstance.remove();
        mountainMapInstance = null;
        mountainMapInitialized = false;
        const section = document.getElementById('mountain-map-section');
        if (section && section.style.display !== 'none') renderMountainMap();
    }
}

const nearMissSortState = { col: 'closest', dir: 'asc' };

function renderNearMissList() {
    const el = document.getElementById('mountain-near-miss-table');
    if (!el) return;
    if (!nearMissComputed) {
        el.innerHTML = '<p class="no-location-note" style="margin:8px 0">Near misses haven\'t been scanned yet.</p>';
        return;
    }
    if (!nearMissPeaks.size) {
        el.innerHTML = `<p class="no-location-note" style="margin:8px 0">No near misses — every peak within ${NEAR_MISS_RADIUS_M}m of one of your activities was successfully summited.</p>`;
        return;
    }

    // Each entry: { peak, visits, closest }
    const rows = [...nearMissPeaks.entries()]
        .map(([id, visits]) => {
            const peak = mountainPeaks.find(p => p.id === id);
            if (!peak) return null;
            const closest = visits.reduce((best, v) => (!best || v.distance < best.distance) ? v : best, null);
            return { peak, visits, closest };
        })
        .filter(Boolean)
        .filter(r => !hiddenPeakIds.has(r.peak.id));

    rows.sort((a, b) => {
        const dir = nearMissSortState.dir === 'asc' ? 1 : -1;
        switch (nearMissSortState.col) {
            case 'peak': return dir * (a.peak.name || '').localeCompare(b.peak.name || '');
            case 'elevation': return dir * (a.peak.ele - b.peak.ele);
            case 'closest': return dir * (a.closest.distance - b.closest.distance);
            case 'activities': return dir * (a.visits.length - b.visits.length);
            default: return 0;
        }
    });

    if (!rows.length) {
        el.innerHTML = '<p class="no-location-note" style="margin:8px 0">No near misses to show.</p>';
        return;
    }

    const headers = [
        { label: 'Peak', col: 'peak' },
        { label: 'Elevation', col: 'elevation' },
        { label: 'Closest', col: 'closest' },
        { label: 'Activities', col: 'activities' },
    ];

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label, col }) => {
        const th = document.createElement('th');
        const isActive = nearMissSortState.col === col;
        th.classList.add('sortable');
        if (isActive) th.classList.add('sort-active');

        const indicator = document.createElement('span');
        indicator.className = 'sort-indicator';
        indicator.textContent = isActive ? (nearMissSortState.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';

        th.appendChild(document.createTextNode(label));
        th.appendChild(indicator);
        th.addEventListener('click', () => {
            if (nearMissSortState.col === col) {
                nearMissSortState.dir = nearMissSortState.dir === 'asc' ? 'desc' : 'asc';
            } else {
                nearMissSortState.col = col;
                nearMissSortState.dir = (col === 'peak' || col === 'closest') ? 'asc' : 'desc';
            }
            renderNearMissList();
        });
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    rows.forEach(({ peak, visits, closest }) => {
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td><button type="button" class="peak-name-link">${escHtml(peak.name || 'Unnamed')}</button></td>
            <td>${mToFt(peak.ele).toLocaleString()} ft <span class="mh-ele-m">(${Math.round(peak.ele).toLocaleString()}m)</span></td>
            <td>${closest.distance}m</td>
            <td>${visits.length}</td>`;
        tr.querySelector('.peak-name-link').addEventListener('click', () => showPeakMapPopup(peak, visits));
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);

    const wasOpen = el.querySelector('.collapsible-body')?.style.display !== 'none';
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`Near Misses (${rows.length})`, wrapper, { collapsed: !wasOpen }));
}

const hiddenPeaksSortState = { col: 'elevation', dir: 'desc' };

function renderHiddenPeaksList() {
    const el = document.getElementById('mountain-hidden-table');
    if (!el) return;
    if (!hiddenPeakIds.size) {
        el.innerHTML = '<p class="no-location-note" style="margin:8px 0">No peaks hidden yet. While in edit mode, click × on any peak to hide it from the leaderboards.</p>';
        return;
    }

    const rows = [...hiddenPeakIds]
        .map(id => mountainPeaks.find(p => p.id === id))
        .filter(Boolean);

    rows.sort((a, b) => {
        const dir = hiddenPeaksSortState.dir === 'asc' ? 1 : -1;
        switch (hiddenPeaksSortState.col) {
            case 'peak': return dir * (a.name || '').localeCompare(b.name || '');
            case 'elevation': return dir * ((a.ele || 0) - (b.ele || 0));
            default: return 0;
        }
    });

    const headers = [
        { label: 'Peak', col: 'peak' },
        { label: 'Elevation', col: 'elevation' },
        { label: '', col: null },
    ];

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label, col }) => {
        const th = document.createElement('th');
        if (col) {
            const isActive = hiddenPeaksSortState.col === col;
            th.classList.add('sortable');
            if (isActive) th.classList.add('sort-active');

            const indicator = document.createElement('span');
            indicator.className = 'sort-indicator';
            indicator.textContent = isActive ? (hiddenPeaksSortState.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';

            th.appendChild(document.createTextNode(label));
            th.appendChild(indicator);
            th.addEventListener('click', () => {
                if (hiddenPeaksSortState.col === col) {
                    hiddenPeaksSortState.dir = hiddenPeaksSortState.dir === 'asc' ? 'desc' : 'asc';
                } else {
                    hiddenPeaksSortState.col = col;
                    hiddenPeaksSortState.dir = col === 'peak' ? 'asc' : 'desc';
                }
                renderHiddenPeaksList();
            });
        } else {
            th.textContent = label;
        }
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    rows.forEach(peak => {
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${escHtml(peak.name || 'Unnamed')}</td>
            <td>${mToFt(peak.ele).toLocaleString()} ft <span class="mh-ele-m">(${Math.round(peak.ele).toLocaleString()}m)</span></td>
            <td style="text-align:right"><button type="button" class="peak-restore-btn">Restore</button></td>`;
        tr.querySelector('.peak-restore-btn').addEventListener('click', () => unhidePeak(peak.id));
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);

    const wasOpen = el.querySelector('.collapsible-body')?.style.display !== 'none';
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`Hidden Peaks (${rows.length})`, wrapper, { collapsed: !wasOpen }));
}

// Small map popup centered on a peak. Activity polylines that detected this
// peak are overlaid so the user can visually verify whether their track went
// directly over it (real summit) or just passed near (sub-peak).
function showPeakMapPopup(peak, visits) {
    document.getElementById('peak-map-popup')?.remove();

    const dialog = document.createElement('dialog');
    dialog.id = 'peak-map-popup';
    dialog.className = 'peak-map-popup';

    const header = document.createElement('div');
    header.className = 'summit-list-header';

    const title = document.createElement('h3');
    title.className = 'summit-list-title';
    title.textContent = peak.name || 'Unnamed Peak';

    const subtitle = document.createElement('span');
    subtitle.className = 'summit-list-subtitle';
    subtitle.textContent = `${mToFt(peak.ele).toLocaleString()} ft · ${visits.length} visit${visits.length === 1 ? '' : 's'}`;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'summit-list-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';

    header.appendChild(title);
    header.appendChild(subtitle);
    header.appendChild(closeBtn);

    const mapEl = document.createElement('div');
    mapEl.className = 'peak-map-canvas';

    // Basemap toggle (OSM ↔ OpenTopoMap) + hide button row
    const controls = document.createElement('div');
    controls.className = 'peak-map-controls';

    const tileBtn = document.createElement('button');
    tileBtn.type = 'button';
    tileBtn.className = 'peak-map-tile-btn';
    tileBtn.textContent = 'Topo view';

    const hideBtn = document.createElement('button');
    hideBtn.type = 'button';
    hideBtn.className = 'peak-map-hide-btn';
    hideBtn.textContent = 'Hide this peak';

    controls.appendChild(tileBtn);
    controls.appendChild(hideBtn);

    dialog.appendChild(header);
    dialog.appendChild(mapEl);
    dialog.appendChild(controls);
    document.body.appendChild(dialog);

    closeBtn.addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => {
        if (mapInstance) mapInstance.remove();
        dialog.remove();
    });
    dialog.showModal();

    const osmTiles = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenStreetMap contributors',
        maxZoom: 19,
    });
    const topoTiles = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenTopoMap (CC-BY-SA)',
        maxZoom: 17,
    });

    const mapInstance = L.map(mapEl, { center: [peak.lat, peak.lng], zoom: 14, layers: [osmTiles] });

    L.circleMarker([peak.lat, peak.lng], {
        radius: 8, color: '#FF5722', fillColor: '#FF5722', fillOpacity: 0.85, weight: 2,
    }).addTo(mapInstance).bindTooltip(escHtml(peak.name || 'Unnamed Peak'), { permanent: false });

    // Two radii so the user can see what triggers a summit and what's
    // required to "really leave" before the next lap is counted.
    // Entry radius (solid): a track point inside this counts as a summit.
    L.circle([peak.lat, peak.lng], {
        radius: SUMMIT_RADIUS_M, color: '#FF5722', fillColor: '#FF5722',
        fillOpacity: 0.08, weight: 2,
    }).addTo(mapInstance).bindTooltip(`Summit radius (${SUMMIT_RADIUS_M}m)`, { sticky: true });
    // Exit radius (dashed): you must travel beyond this before re-entering counts as another lap.
    L.circle([peak.lat, peak.lng], {
        radius: LAP_EXIT_RADIUS_M, color: '#FFC107', fillOpacity: 0,
        weight: 1.5, dashArray: '6,5',
    }).addTo(mapInstance).bindTooltip(`Lap-exit radius (${LAP_EXIT_RADIUS_M}m)`, { sticky: true });

    // Overlay polylines for the activities that detected this peak
    const visitedActIds = new Set(visits.map(v => v.actId));
    for (const act of currentSlim) {
        if (!visitedActIds.has(act.i) || !act.p) continue;
        const points = decodePolyline(act.p);
        if (!points.length) continue;
        L.polyline(points, { color: '#4CAF50', weight: 3, opacity: 0.85 }).addTo(mapInstance);
    }

    // Resize once layout settles (dialog appears after a tick)
    setTimeout(() => mapInstance.invalidateSize(), 60);

    // Topo / OSM toggle
    let usingTopo = false;
    tileBtn.addEventListener('click', () => {
        if (usingTopo) {
            mapInstance.removeLayer(topoTiles);
            mapInstance.addLayer(osmTiles);
            tileBtn.textContent = 'Topo view';
        } else {
            mapInstance.removeLayer(osmTiles);
            mapInstance.addLayer(topoTiles);
            tileBtn.textContent = 'OSM view';
        }
        usingTopo = !usingTopo;
    });

    hideBtn.addEventListener('click', async () => {
        await hidePeak(peak.id);
        dialog.close();
    });
}

// Opens a modal listing every summit visit for a peak, newest first.
// Tiebreaks same-day visits by Strava activity ID descending — Strava IDs are
// auto-incrementing, so higher ID = activity created later in the day.
function showSummitListPopup(peak, visits) {
    const sorted = [...visits].sort((a, b) => {
        const dateCmp = (b.date || '').localeCompare(a.date || '');
        if (dateCmp !== 0) return dateCmp;
        const actCmp = (b.actId || 0) - (a.actId || 0);
        if (actCmp !== 0) return actCmp;
        return (b.lap || 0) - (a.lap || 0);  // higher lap = later in the activity
    });

    // Count laps per activity so we only show "Lap N of M" when there's >1 lap.
    const lapsByAct = new Map();
    for (const v of sorted) lapsByAct.set(v.actId, (lapsByAct.get(v.actId) || 0) + 1);

    document.getElementById('summit-list-popup')?.remove();

    const dialog = document.createElement('dialog');
    dialog.id = 'summit-list-popup';
    dialog.className = 'summit-list-popup';

    const header = document.createElement('div');
    header.className = 'summit-list-header';

    const title = document.createElement('h3');
    title.className = 'summit-list-title';
    title.textContent = peak.name || 'Unnamed Peak';

    const subtitle = document.createElement('span');
    subtitle.className = 'summit-list-subtitle';
    subtitle.textContent = `${sorted.length} summit${sorted.length === 1 ? '' : 's'}`;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'summit-list-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';

    header.appendChild(title);
    header.appendChild(subtitle);
    header.appendChild(closeBtn);

    const list = document.createElement('div');
    list.className = 'summit-list-rows';
    sorted.forEach(v => {
        const row = document.createElement('div');
        row.className = 'summit-list-row';

        const dateSpan = document.createElement('span');
        dateSpan.className = 'summit-list-date';
        dateSpan.textContent = v.date ? formatActivityDate(v.date) : '—';

        const nameEl = v.actId
            ? Object.assign(document.createElement('a'), {
                href: `https://www.strava.com/activities/${v.actId}`,
                target: '_blank',
                rel: 'noopener',
                className: 'activity-popup-link',
                textContent: v.actName || 'Untitled',
            })
            : Object.assign(document.createElement('span'), { textContent: v.actName || 'Untitled' });

        row.appendChild(dateSpan);
        row.appendChild(nameEl);

        const totalLaps = lapsByAct.get(v.actId);
        if (totalLaps > 1 && v.lap) {
            const lapBadge = document.createElement('span');
            lapBadge.className = 'summit-list-lap';
            lapBadge.textContent = `Lap ${v.lap} of ${totalLaps}`;
            row.appendChild(lapBadge);
        }

        list.appendChild(row);
    });

    dialog.appendChild(header);
    dialog.appendChild(list);
    document.body.appendChild(dialog);

    closeBtn.addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', e => { if (e.target === dialog) dialog.close(); });
    dialog.addEventListener('close', () => dialog.remove());
    dialog.showModal();
}

const mountainSortState = { col: 'elevation', dir: 'desc' };
const PEAKS_TABLE_DEFAULT_LIMIT = 100;
let peaksTableExpanded = false;

function renderMountainTable() {
    const tableEl = document.getElementById('mountain-table');
    if (!tableEl || !mountainVisits.size) return;

    const rows = [...mountainVisits.entries()]
        .map(([id, pvs]) => {
            const peak = mountainPeaks.find(p => p.id === id);
            const last = [...pvs].sort((a, b) => b.date.localeCompare(a.date) || (Number(b.actId) || 0) - (Number(a.actId) || 0))[0];
            return { peak, pvs, last };
        })
        .filter(r => r.peak && r.peak.name && !hiddenPeakIds.has(r.peak.id));

    // Sort based on current state
    rows.sort((a, b) => {
        const dir = mountainSortState.dir === 'asc' ? 1 : -1;
        switch (mountainSortState.col) {
            case 'peak': return dir * a.peak.name.localeCompare(b.peak.name);
            case 'elevation': return dir * (a.peak.ele - b.peak.ele);
            case 'summits': return dir * (a.pvs.length - b.pvs.length);
            case 'last': return dir * (a.last.date || '').localeCompare(b.last.date || '');
            default: return 0;
        }
    });

    const headers = [
        { label: '#', col: null },
        { label: 'Peak', col: 'peak' },
        { label: '', col: null },                    // country flag
        { label: 'Elevation', col: 'elevation' },
        { label: 'Summits', col: 'summits' },
        { label: 'Last Summit', col: 'last' },
    ];
    if (mountainEditMode) headers.push({ label: '', col: null });  // hide button column

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label, col }) => {
        const th = document.createElement('th');
        if (col) {
            const isActive = mountainSortState.col === col;
            th.classList.add('sortable');
            if (isActive) th.classList.add('sort-active');
            if (col === 'summits') th.style.textAlign = 'center';

            const indicator = document.createElement('span');
            indicator.className = 'sort-indicator';
            indicator.textContent = isActive ? (mountainSortState.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';

            th.appendChild(document.createTextNode(label));
            th.appendChild(indicator);
            th.addEventListener('click', () => {
                if (mountainSortState.col === col) {
                    mountainSortState.dir = mountainSortState.dir === 'asc' ? 'desc' : 'asc';
                } else {
                    mountainSortState.col = col;
                    mountainSortState.dir = col === 'peak' ? 'asc' : 'desc';
                }
                renderMountainTable();
            });
        } else {
            th.textContent = label;
        }
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const totalRows = rows.length;
    const showAll = peaksTableExpanded || totalRows <= PEAKS_TABLE_DEFAULT_LIMIT;
    const visibleRows = showAll ? rows : rows.slice(0, PEAKS_TABLE_DEFAULT_LIMIT);

    const tbody = document.createElement('tbody');
    visibleRows.forEach(({ peak, pvs, last }, i) => {
        const href = last.actId ? `https://www.strava.com/activities/${last.actId}` : null;
        const country = peakCountry(peak, pvs);
        const flag = countryFlag(country);
        const peakNameCell = mountainEditMode
            ? `<button type="button" class="peak-name-link">${escHtml(peak.name)}</button>`
            : escHtml(peak.name);
        const hideCell = mountainEditMode
            ? `<td style="text-align:right"><button type="button" class="peak-hide-btn" aria-label="Hide ${escHtml(peak.name)}">×</button></td>`
            : '';
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${i + 1}</td>
            <td>${peakNameCell}</td>
            <td class="peak-country" title="${escHtml(country)}">${flag}</td>
            <td>${mToFt(peak.ele).toLocaleString()} ft <span class="mh-ele-m">(${Math.round(peak.ele).toLocaleString()}m)</span></td>
            <td style="text-align:center"><button type="button" class="summit-count-link">${pvs.length}</button></td>
            <td>${href
                ? `<a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(last.actName)}</a>`
                : escHtml(last.actName || '—')}
                ${last.date ? `<div class="activity-popup-date">${formatActivityDate(last.date)}</div>` : ''}
            </td>${hideCell}`;
        tr.querySelector('.summit-count-link').addEventListener('click', () => showSummitListPopup(peak, pvs));
        tr.querySelector('.peak-name-link')?.addEventListener('click', () => showPeakMapPopup(peak, pvs));
        tr.querySelector('.peak-hide-btn')?.addEventListener('click', () => hidePeak(peak.id));
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);

    // Collapsed on first render; preserve the user's open/closed choice on re-renders
    const existing = tableEl.querySelector('.collapsible-body');
    const wasOpen = existing ? existing.style.display !== 'none' : false;
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);

    // Combine the table + a Show More/Less toggle into a single content element
    // so the makeCollapsible body holds both.
    const body = document.createElement('div');
    body.appendChild(wrapper);
    if (totalRows > PEAKS_TABLE_DEFAULT_LIMIT) {
        const toggleWrap = document.createElement('div');
        toggleWrap.className = 'peaks-table-toggle';
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'peaks-table-toggle-btn';
        toggleBtn.textContent = peaksTableExpanded
            ? `Show top ${PEAKS_TABLE_DEFAULT_LIMIT}`
            : `Show all ${totalRows}`;
        toggleBtn.addEventListener('click', () => {
            peaksTableExpanded = !peaksTableExpanded;
            renderMountainTable();
        });
        toggleWrap.appendChild(toggleBtn);
        body.appendChild(toggleWrap);
    }

    tableEl.innerHTML = '';
    tableEl.appendChild(makeCollapsible(`Highest Peaks Summited (${totalRows})`, body, { collapsed: !wasOpen }));
}

const repeatSummitSortState = { col: 'times', dir: 'desc' };

function renderRepeatSummitLeaderboard() {
    const el = document.getElementById('mountain-repeat-table');
    if (!el) return;

    const rows = [...mountainVisits.entries()]
        .map(([id, pvs]) => {
            const peak = mountainPeaks.find(p => p.id === id);
            const last = peak ? [...pvs].sort((a, b) => b.date.localeCompare(a.date) || (Number(b.actId) || 0) - (Number(a.actId) || 0))[0] : null;
            return { peak, pvs, last };
        })
        .filter(r => r.peak && r.peak.name && r.pvs.length >= 2 && !hiddenPeakIds.has(r.peak.id));

    rows.sort((a, b) => {
        const dir = repeatSummitSortState.dir === 'asc' ? 1 : -1;
        switch (repeatSummitSortState.col) {
            case 'peak': return dir * a.peak.name.localeCompare(b.peak.name);
            case 'elevation': return dir * (a.peak.ele - b.peak.ele);
            case 'times': return dir * (a.pvs.length - b.pvs.length);
            case 'last': return dir * (a.last.date || '').localeCompare(b.last.date || '');
            default: return 0;
        }
    });

    if (!rows.length) { el.innerHTML = ''; return; }

    const headerSpec = [
        { label: '#', col: null }, { label: 'Peak', col: 'peak' }, { label: '', col: null }, { label: 'Elevation', col: 'elevation' },
        { label: 'Times Climbed', col: 'times', center: true }, { label: 'Last Summit', col: 'last' },
    ];
    if (mountainEditMode) headerSpec.push({ label: '', col: null });

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headerSpec.forEach(({ label, col, center }) => {
        const th = document.createElement('th');
        if (col) {
            const isActive = repeatSummitSortState.col === col;
            th.classList.add('sortable');
            if (isActive) th.classList.add('sort-active');
            if (center) th.style.textAlign = 'center';

            const indicator = document.createElement('span');
            indicator.className = 'sort-indicator';
            indicator.textContent = isActive ? (repeatSummitSortState.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';

            th.appendChild(document.createTextNode(label));
            th.appendChild(indicator);
            th.addEventListener('click', () => {
                if (repeatSummitSortState.col === col) {
                    repeatSummitSortState.dir = repeatSummitSortState.dir === 'asc' ? 'desc' : 'asc';
                } else {
                    repeatSummitSortState.col = col;
                    repeatSummitSortState.dir = col === 'peak' ? 'asc' : 'desc';
                }
                renderRepeatSummitLeaderboard();
            });
        } else {
            th.textContent = label;
            if (center) th.style.textAlign = 'center';
        }
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    rows.forEach(({ peak, pvs, last }, i) => {
        const href = last.actId ? `https://www.strava.com/activities/${last.actId}` : null;
        const country = peakCountry(peak, pvs);
        const flag = countryFlag(country);
        const peakNameCell = mountainEditMode
            ? `<button type="button" class="peak-name-link">${escHtml(peak.name)}</button>`
            : escHtml(peak.name);
        const hideCell = mountainEditMode
            ? `<td style="text-align:right"><button type="button" class="peak-hide-btn" aria-label="Hide ${escHtml(peak.name)}">×</button></td>`
            : '';
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${i + 1}</td>
            <td>${peakNameCell}</td>
            <td class="peak-country" title="${escHtml(country)}">${flag}</td>
            <td>${mToFt(peak.ele).toLocaleString()} ft <span class="mh-ele-m">(${Math.round(peak.ele).toLocaleString()}m)</span></td>
            <td style="text-align:center"><button type="button" class="summit-count-link">${pvs.length}×</button></td>
            <td>${href
                ? `<a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(last.actName)}</a>`
                : escHtml(last.actName || '—')}
                ${last.date ? `<div class="activity-popup-date">${formatActivityDate(last.date)}</div>` : ''}
            </td>${hideCell}`;
        tr.querySelector('.summit-count-link').addEventListener('click', () => showSummitListPopup(peak, pvs));
        tr.querySelector('.peak-name-link')?.addEventListener('click', () => showPeakMapPopup(peak, pvs));
        tr.querySelector('.peak-hide-btn')?.addEventListener('click', () => hidePeak(peak.id));
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);

    const existing = el.querySelector('.collapsible-body');
    const wasOpen = existing ? existing.style.display !== 'none' : false;
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`Most Summited Peaks (${rows.length})`, wrapper, { collapsed: !wasOpen }));
}

const elevSortState = { col: 'elev', dir: 'desc' };

function renderElevationLeaderboard() {
    const el = document.getElementById('mountain-elev-table');
    if (!el) return;

    let rows = currentSlim
        .filter(a => ELEVATION_ACTIVITY_TYPES.has(a.t) && (a.e || 0) > 0);

    // Sort based on current state
    rows.sort((a, b) => {
        const dir = elevSortState.dir === 'asc' ? 1 : -1;
        switch (elevSortState.col) {
            case 'activity': return dir * (a.n || '').localeCompare(b.n || '');
            case 'type': return dir * (a.t || '').localeCompare(b.t || '');
            case 'elev': return dir * (a.e - b.e);
            case 'date': {
                const dateCmp = (a.d || '').localeCompare(b.d || '');
                if (dateCmp !== 0) return dir * dateCmp;
                return dir * ((a.i || 0) - (b.i || 0));
            }
            default: return 0;
        }
    });

    rows = rows.slice(0, 20);
    if (!rows.length) return;

    const headers = [
        { label: '#', col: null },
        { label: 'Activity', col: 'activity' },
        { label: 'Type', col: 'type' },
        { label: 'Elev. Gain', col: 'elev' },
        { label: 'Date', col: 'date' },
    ];

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label, col }) => {
        const th = document.createElement('th');
        if (col) {
            const isActive = elevSortState.col === col;
            th.classList.add('sortable');
            if (isActive) th.classList.add('sort-active');

            const indicator = document.createElement('span');
            indicator.className = 'sort-indicator';
            indicator.textContent = isActive ? (elevSortState.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';

            th.appendChild(document.createTextNode(label));
            th.appendChild(indicator);
            th.addEventListener('click', () => {
                if (elevSortState.col === col) {
                    elevSortState.dir = elevSortState.dir === 'asc' ? 'desc' : 'asc';
                } else {
                    elevSortState.col = col;
                    elevSortState.dir = col === 'activity' || col === 'type' ? 'asc' : 'desc';
                }
                renderElevationLeaderboard();
            });
        } else {
            th.textContent = label;
        }
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    rows.forEach((a, i) => {
        const href = a.i ? `https://www.strava.com/activities/${a.i}` : null;
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${i + 1}</td>
            <td>${href
                ? `<a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(a.n || 'Untitled')}</a>`
                : escHtml(a.n || 'Untitled')}</td>
            <td>${escHtml(typeLabel(a.t))}</td>
            <td>${mToFt(a.e).toLocaleString()} ft <span class="mh-ele-m">(${Math.round(a.e).toLocaleString()}m)</span></td>
            <td>${a.d ? formatActivityDate(a.d) : '—'}</td>`;
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);

    const existing = el.querySelector('.collapsible-body');
    const wasOpen = existing ? existing.style.display !== 'none' : false;
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`Most Elevation Gain Activities (Top ${rows.length})`, wrapper, { collapsed: !wasOpen }));
}

function renderMountainMap() {
    if (!mountainHunterReady) {
        setMountainStatus('Summit data not ready yet — try again in a moment.');
        return;
    }

    // Center on visited peaks, or foot activity centroid as fallback
    let clat, clng, czoom;
    if (mountainVisits.size > 0) {
        const vPeaks = [...mountainVisits.keys()].map(id => mountainPeaks.find(p => p.id === id)).filter(Boolean);
        clat  = vPeaks.reduce((s, p) => s + p.lat, 0) / vPeaks.length;
        clng  = vPeaks.reduce((s, p) => s + p.lng, 0) / vPeaks.length;
        czoom = 9;
    } else {
        const summitActs = currentSlim.filter(a => MOUNTAIN_ACTIVITY_TYPES.has(a.t) && a.l);
        clat  = summitActs.reduce((s, a) => s + a.l[0], 0) / summitActs.length;
        clng  = summitActs.reduce((s, a) => s + a.l[1], 0) / summitActs.length;
        czoom = 8;
    }

    mountainMapInstance = L.map('mountain-map', { center: [clat, clng], zoom: czoom });
    mountainMapIsDark = true;  // setupStravaBasemaps defaults to the dark basemap
    setupStravaBasemaps(mountainMapInstance, {
        onThemeChange: (isDark) => { mountainMapIsDark = isDark; restyleUnvisitedPeaks(); },
    });
    new LocationControl().addTo(mountainMapInstance);

    // Three layer groups so the legend filter buttons can toggle visibility
    // instantly without re-rendering all peak markers.
    mountainSummitedLayer = L.layerGroup();
    mountainNearMissLayer = L.layerGroup();
    mountainUnvisitedLayer = L.layerGroup();

    for (const peak of mountainPeaks) {
        if (!peak.name || hiddenPeakIds.has(peak.id)) continue;
        const pvs   = mountainVisits.get(peak.id);
        const visited = !!pvs;
        const isNearMiss = !visited && mountainEditMode && nearMissPeaks.has(peak.id);
        const last  = visited ? [...pvs].sort((a, b) => b.date.localeCompare(a.date) || (Number(b.actId) || 0) - (Number(a.actId) || 0))[0] : null;
        const href  = last?.actId ? `https://www.strava.com/activities/${last.actId}` : null;

        // Three states: summited (green), near-miss in edit mode (orange), unsummited (faint white)
        let stroke, fill, fillOp, weight, radius;
        if (visited)        { stroke = '#4CAF50'; fill = '#4CAF50'; fillOp = 0.85; weight = 2; radius = 7; }
        else if (isNearMiss){ stroke = '#FF9800'; fill = '#FF9800'; fillOp = 0.7;  weight = 2; radius = 6; }
        else                { stroke = faintStroke(mountainMapIsDark); fill = faintFill(mountainMapIsDark); fillOp = 0.5; weight = 1; radius = 4; }

        const nearMissVisits = isNearMiss ? nearMissPeaks.get(peak.id) : null;
        const closestMiss = nearMissVisits
            ? nearMissVisits.reduce((best, v) => (!best || v.distance < best.distance) ? v : best, null)
            : null;

        const marker = L.circleMarker([peak.lat, peak.lng], {
            radius, color: stroke, fillColor: fill, fillOpacity: fillOp, weight,
        })
        .bindPopup(`
            <div class="activity-popup-inner">
                <div class="activity-popup-type" style="color:${stroke}">
                    ▲ ${mToFt(peak.ele).toLocaleString()} ft (${Math.round(peak.ele).toLocaleString()}m)
                </div>
                <div class="activity-popup-name">${escHtml(peak.name || 'Unnamed Peak')}</div>
                <div class="activity-popup-date">
                    ${visited
                        ? `Summited ${pvs.length}× · Last: ${last.date ? formatActivityDate(last.date) : '?'}
                           ${href ? `<br><a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(last.actName)}</a>` : ''}`
                        : isNearMiss
                            ? `Near miss — closest pass: ${closestMiss.distance}m
                               <br><span class="mh-sublabel">${nearMissVisits.length} activit${nearMissVisits.length === 1 ? 'y' : 'ies'} came within ${NEAR_MISS_RADIUS_M}m</span>`
                            : 'Not yet summited'}
                </div>
            </div>`, { className: 'activity-popup' });

        // In edit mode, clicking a near-miss marker opens the peak map popup so
        // the user can verify whether the trail actually went over the summit.
        if (isNearMiss) {
            marker.on('click', () => showPeakMapPopup(peak, nearMissVisits));
        }
        if (visited)         marker.addTo(mountainSummitedLayer);
        else if (isNearMiss) marker.addTo(mountainNearMissLayer);
        else                 marker.addTo(mountainUnvisitedLayer);
    }

    // Add layers based on current filter state
    if (mountainMapFilters.summited)  mountainSummitedLayer.addTo(mountainMapInstance);
    if (mountainMapFilters.nearMiss)  mountainNearMissLayer.addTo(mountainMapInstance);
    if (mountainMapFilters.unvisited) mountainUnvisitedLayer.addTo(mountainMapInstance);

    mountainMapInitialized = true;
    setMountainStatus('');
}

// Called by the legend filter buttons to toggle marker visibility.
// `kind` is 'summited' | 'nearMiss' | 'unvisited'.
function toggleMountainMapFilter(kind) {
    mountainMapFilters[kind] = !mountainMapFilters[kind];
    const layer = kind === 'summited' ? mountainSummitedLayer
                : kind === 'nearMiss' ? mountainNearMissLayer
                : mountainUnvisitedLayer;
    if (mountainMapInstance && layer) {
        if (mountainMapFilters[kind]) layer.addTo(mountainMapInstance);
        else mountainMapInstance.removeLayer(layer);
    }
    // Reflect in the legend buttons' visual state
    document.querySelectorAll('[data-mountain-filter]').forEach(el => {
        const k = el.getAttribute('data-mountain-filter');
        el.classList.toggle('off', !mountainMapFilters[k]);
    });
}

// Re-color un-summited peak markers when the basemap switches dark↔light.
// Summited (green) and near-miss (orange) markers contrast on either basemap.
function restyleUnvisitedPeaks() {
    if (!mountainUnvisitedLayer) return;
    mountainUnvisitedLayer.eachLayer(m => m.setStyle({
        color:     faintStroke(mountainMapIsDark),
        fillColor: faintFill(mountainMapIsDark),
    }));
}

function setMountainStatus(msg) {
    const el = document.getElementById('mountain-status');
    if (el) el.textContent = msg;
}

// pct: 0–100, label: string shown below the bar. Pass pct=null to hide.
function setMountainProgress(pct, label) {
    const wrap  = document.getElementById('mountain-progress-wrap');
    const bar   = document.getElementById('mountain-progress-bar');
    const lbl   = document.getElementById('mountain-progress-label');
    if (!wrap) return;
    if (pct === null) {
        wrap.style.display = 'none';
        return;
    }
    wrap.style.display = 'block';
    if (bar) bar.style.setProperty('--mh-progress', `${Math.min(100, pct).toFixed(1)}%`);
    if (lbl) lbl.textContent = label || '';
}

async function resetMountainData() {
    if (!confirm('Clear cached mountain peak data? Peaks will be re-fetched from OpenStreetMap.')) return;
    // Clear server caches
    try { await adminPost('/peaks/reset'); } catch {}
    try { await adminPost('/summits/reset'); } catch {}
    // Clear any legacy localStorage keys
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k?.startsWith('mountain_peaks_')) keys.push(k);
    }
    keys.forEach(k => localStorage.removeItem(k));
    peakCellCache = {};
    peakCacheLoaded = true;     // a deliberate fresh start may be saved
    summitCacheLoaded = true;
    mountainPeaks = [];
    mountainVisits = new Map();
    summitProcessedIds = new Set();
    summitScannedCells = {};
    summitScannedHikers = [];
    mountainHunterReady = false;
    mountainMapInitialized = false;
    if (mountainMapInstance) { mountainMapInstance.remove(); mountainMapInstance = null; }
    dbg('Mountain cache cleared (server + local) — re-initialising…');
    initMountainHunter().catch(err => dbg(`Mountain reset error: ${err.message}`));
}

async function initMountainHunter() {
    if (!currentSlim.length) return;

    // Elevation gain stat is instant — show it right away
    renderMountainQuickStats();

    // Concurrency guard — if already running (e.g. from a prior geocodeAndRender),
    // queue one more run for when it ends (a sync may have brought new
    // activities since the in-progress run read currentSlim).
    if (mountainHunterRunning) {
        mountainRescanQueued = true;
        dbg('Mountain Hunter: already running — rescan queued');
        return;
    }

    const summitActs = currentSlim.filter(a => MOUNTAIN_ACTIVITY_TYPES.has(a.t) && a.l);
    if (!summitActs.length) {
        setMountainStatus('No hikes, runs, walks or rides found.');
        return;
    }

    // Already initialised: only do work if a sync brought in foot activities we
    // haven't scanned for summits yet — otherwise just re-render from memory.
    if (mountainHunterReady) {
        const hasNew = currentSlim.some(a => MOUNTAIN_ACTIVITY_TYPES.has(a.t) && a.p && !summitProcessedIds.has(a.i));
        if (!hasNew) { renderMountainStats(); return; }
        dbg('Mountain Hunter: new activities detected — rescanning summits');
    }

    mountainHunterRunning = true;
    try {
        const plan = await planMountainCells(summitActs);
        if (!plan) {
            setMountainStatus('No named peaks found in your activity area.');
            return;
        }

        // Load summit/hidden caches only on the first run; on a rescan they're
        // already in memory and detectMountainSummits picks up where it left off.
        if (!mountainHunterReady) {
            await loadSummitCache();
            await loadHiddenPeaks();
        }

        // Summits from the cached peaks first (expired copies included), so a
        // slow or failing Overpass never holds them up or keeps them unsaved.
        mountainPeaks = await peaksFromCache(plan.cells);
        if (mountainPeaks.length) await scanMountainSummits(summitActs);

        // Then refresh stale cells in the background. A cell that gained peaks
        // makes detectMountainSummits re-scan everything against them.
        // Only a logged-in page can save the refreshed cells (/peaks/save needs
        // the admin password), so a visitor's page would repeat the same
        // Overpass queries on every visit: it shows the cached peaks instead.
        if (plan.stale.length && !isLoggedIn()) {
            dbg(`Mountain peaks: ${plan.stale.length} stale cell(s) left for a logged-in visit (not logged in — nothing would be saved)`);
        } else if (plan.stale.length) {
            await refreshStaleCells(plan.cells, plan.stale, async () => {
                mountainPeaks = await peaksFromCache(plan.cells);
                await scanMountainSummits(summitActs);
            });
        }
        if (!mountainPeaks.length) {
            setMountainStatus(plan.stale.length
                ? 'Couldn’t load peaks from OpenStreetMap — they’ll load on a later visit.'
                : 'No named peaks found in your activity area.');
        }
    } catch (err) {
        setMountainProgress(null);
        setMountainStatus(`Error: ${err.message}`);
        dbg(`Mountain Hunter error: ${err.message}`);
    } finally {
        mountainHunterRunning = false;
        if (mountainRescanQueued) {
            mountainRescanQueued = false;
            initMountainHunter().catch(err => dbg(`Mountain Hunter rescan error: ${err.message}`));
        }
    }
}

async function scanMountainSummits(summitActs) {
    setMountainStatus(`Scanning ${summitActs.length} activities for summits…`);
    mountainVisits = await detectMountainSummits(mountainPeaks);

    mountainHunterReady = true;
    setMountainProgress(100, `Complete — ${mountainVisits.size} peak${mountainVisits.size !== 1 ? 's' : ''} summited`);
    setTimeout(() => setMountainProgress(null), 2000);
    setMountainStatus('');
    renderMountainStats();
    if (mountainMapInitialized) rebuildMountainMap();  // refresh markers if the map is open
    if (typeof renderUserTravel === 'function') renderUserTravel();
    dbg(`Mountain Hunter: ${mountainVisits.size} peaks summited out of ${mountainPeaks.length} in region`);
}

// Rebuild the mountain map in place (preserving the user's pan/zoom) so newly
// summited peaks recolor after a sync.
function rebuildMountainMap() {
    if (!mountainMapInstance) return;
    const center = mountainMapInstance.getCenter();
    const zoom   = mountainMapInstance.getZoom();
    mountainMapInstance.remove();
    mountainMapInstance = null;
    mountainMapInitialized = false;
    renderMountainMap();
    if (mountainMapInstance) mountainMapInstance.setView(center, zoom, { animate: false });
}

// ── Pass Hunter ───────────────────────────────────────────────────────────────
//
// Tracks Colorado mountain passes climbed by bike. Loads a curated list from
// data/colorado-passes.json and checks each Ride polyline for a crossing within
// PASS_RADIUS_M of the pass point. Mirrors County Hunter's discovery model:
// rides are processed oldest-first so a pass's recorded date = first time climbed.
// Crossing data is persisted in CloudFlare KV via /passes/*.

// VirtualRide excluded — indoor trainer rides have no real-world GPS track.
const PASS_ACTIVITY_TYPES = new Set(['Ride', 'GravelRide', 'EBikeRide', 'MountainBikeRide', 'Handcycle', 'Velomobile']);
// A pass is a single point a road crosses, and seeded coords are best-effort, so
// 1 km comfortably absorbs coordinate error without false positives — you don't
// pass within 1 km of a summit pass without going over it.
const PASS_RADIUS_M = 1000;

let coloradoPasses = [];           // [{id, name, lat, lng, ele, road}] — ele in feet
let passDiscoveries = {};          // passId → { actId, actName, date }
let passProcessedIds = new Set();  // Ride activity IDs already scanned
let passHunterReady = false;
let passHunterRunning = false;     // concurrency guard — only one run at a time
let passMapInstance = null;
let passMapInitialized = false;
let passMapIsDark = true;
let passUnclimbedMarkers = [];  // not-yet-climbed markers, kept for basemap-change restyling
let rideElevBackfilling = false;  // concurrency guard for the elev_high backfill loop

// Top-N cap for the ride leaderboards (highest high point, most elevation gain)
const RIDE_LEADERBOARD_LIMIT = 25;

function ftToM(ft) { return Math.round(ft / 3.28084); }

function passById(id) { return coloradoPasses.find(p => p.id === id); }

function togglePassMap() {
    const section = document.getElementById('pass-map-section');
    const btn = document.getElementById('pass-toggle-btn');
    if (!section) return;
    const opening = section.style.display === 'none';
    section.style.display = opening ? 'block' : 'none';
    if (btn) btn.textContent = opening ? 'Hide map' : 'Show map';
    if (opening && !passMapInitialized) {
        renderPassMap();
    } else if (opening && passMapInstance) {
        setTimeout(() => passMapInstance.invalidateSize(), 50);
    }
}

function setPassStatus(msg) {
    const el = document.getElementById('pass-status');
    if (el) el.textContent = msg;
}

// Scan each ride's polyline for crossings within PASS_RADIUS_M of a pass.
// Passes already in passDiscoveries are skipped so an earlier (older) climb
// keeps its date. Uses the same 0.5° spatial index + segment-distance test as
// summit detection so simplified-polyline jumps over a pass still register.
function detectPassCrossings(passes, activities) {
    const index = {};
    for (const pass of passes) {
        const key = `${Math.floor(pass.lat * 2)},${Math.floor(pass.lng * 2)}`;
        (index[key] = index[key] || []).push(pass);
    }

    const newDiscoveries = {};
    for (const act of activities) {
        const points = decodePolyline(act.p);
        const crossed = new Set();   // passes already credited within this ride
        let prevLat = null, prevLng = null;
        for (let j = 0; j < points.length; j++) {
            const [lat, lng] = points[j];
            const gr = Math.floor(lat * 2), gc = Math.floor(lng * 2);
            for (let dl = -1; dl <= 1; dl++) {
                for (let dk = -1; dk <= 1; dk++) {
                    const candidates = index[`${gr + dl},${gc + dk}`] || [];
                    for (const pass of candidates) {
                        if (crossed.has(pass.id)) continue;
                        if (passDiscoveries[pass.id] || newDiscoveries[pass.id]) continue;
                        const d = (prevLat === null)
                            ? haversineM(lat, lng, pass.lat, pass.lng)
                            : pointToSegmentM(pass.lat, pass.lng, prevLat, prevLng, lat, lng);
                        if (d <= PASS_RADIUS_M) {
                            crossed.add(pass.id);
                            newDiscoveries[pass.id] = {
                                actId:   act.i,
                                actName: act.n || 'Untitled',
                                date:    act.d || '',
                            };
                        }
                    }
                }
            }
            prevLat = lat; prevLng = lng;
        }
    }
    return newDiscoveries;
}

async function savePassData(catalogIds) {
    try {
        const res = await savePost('/passes/save', {
            ids: Object.keys(passDiscoveries),
            processedIds: [...passProcessedIds],
            discoveries: passDiscoveries,
            order: discoveryOrderStamp(),
            catalogIds: catalogIds || coloradoPasses.map(p => p.id),
        });
        if (!res) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        dbg(`Pass data saved: ${data.passes} passes`);
    } catch (err) {
        dbg(`Pass save failed: ${err.message}`);
    }
}

async function initPassHunter() {
    if (!currentSlim.length) return;
    if (passHunterRunning) {
        dbg('Pass Hunter: already running — skipping duplicate');
        return;
    }
    passHunterRunning = true;

    try {
        // First run loads the catalog + saved state; later runs (e.g. after a
        // sync brings in new rides) reuse what's already in memory and just scan
        // the newly-arrived activities.
        if (!passHunterReady) {
            let catalog, saved;
            try {
                [catalog, saved] = await Promise.all([
                    fetch('/data/colorado-passes.json').then(r => r.json()),
                    fetch(`${WORKER_URL}/passes/all`).then(r => r.json()),
                ]);
            } catch (err) {
                setPassStatus('Failed to load pass data.');
                dbg(`Pass Hunter load error: ${err.message}`);
                return;
            }

            coloradoPasses  = catalog.passes || [];
            passDiscoveries = saved.discoveries || {};
            passProcessedIds = new Set((saved.processedIds || []).filter(Boolean));

            // If the curated catalog changed since the last scan (passes added,
            // removed, or coordinates moved), discard cached results and re-scan
            // every ride from scratch so new passes get back-filled correctly.
            const currentCatalogIds = coloradoPasses.map(p => p.id).slice().sort();
            const savedCatalogIds   = (saved.catalogIds || []).slice().sort();
            if (currentCatalogIds.join(',') !== savedCatalogIds.join(',') && passProcessedIds.size > 0) {
                dbg('Pass Hunter: catalog changed — re-scanning all rides');
                passProcessedIds = new Set();
                passDiscoveries = {};
            }
            // First climbs picked before same-day rides were ordered by start time.
            if (discoveryOrderStale(saved)) {
                dbg('Pass Hunter: re-picking first climbs by start time');
                passProcessedIds = new Set();
                passDiscoveries = {};
            }
            // Drop discoveries for any pass no longer in the catalog
            const catalogIdSet = new Set(currentCatalogIds);
            for (const id of Object.keys(passDiscoveries)) {
                if (!catalogIdSet.has(id)) delete passDiscoveries[id];
            }
        }

        const rides = currentSlim.filter(a => PASS_ACTIVITY_TYPES.has(a.t) && a.i && a.p);
        if (!rides.length) {
            passHunterReady = true;
            setPassStatus('No outdoor rides found yet.');
            renderPassStats();
            return;
        }

        // Oldest-first so a pass's recorded date is its first climb
        const unprocessed = rides.filter(a => !passProcessedIds.has(a.i))
            .sort(byStartTime);

        if (unprocessed.length > 0) {
            dbg(`Pass Hunter: scanning ${unprocessed.length} new ride(s)`);
            const before = Object.keys(passDiscoveries).length;
            const newDisc = detectPassCrossings(coloradoPasses, unprocessed);
            Object.assign(passDiscoveries, newDisc);
            unprocessed.forEach(a => passProcessedIds.add(a.i));
            await savePassData();
            // Refresh the map markers if it's open and a new pass was climbed
            if (passMapInitialized && Object.keys(passDiscoveries).length !== before) {
                rebuildPassMap();
            }
        }

        passHunterReady = true;
        setPassStatus('');
        renderPassStats();
        // Populate each ride's high point (elev_high) in the background — it's not
        // in the bulk activity list, so it's fetched per-ride and cached in KV.
        backfillRideElev();
        dbg(`Pass Hunter: ${Object.keys(passDiscoveries).length}/${coloradoPasses.length} passes climbed`);
    } catch (err) {
        setPassStatus(`Error: ${err.message}`);
        dbg(`Pass Hunter error: ${err.message}`);
    } finally {
        passHunterRunning = false;
    }
}

// Rebuild the pass map in place (preserving the user's pan/zoom) so newly
// climbed passes recolor after a sync.
function rebuildPassMap() {
    if (!passMapInstance) return;
    const center = passMapInstance.getCenter();
    const zoom   = passMapInstance.getZoom();
    passMapInstance.remove();
    passMapInstance = null;
    passMapInitialized = false;
    renderPassMap();
    if (passMapInstance) passMapInstance.setView(center, zoom, { animate: false });
}

function renderPassStats() {
    const el = document.getElementById('pass-stats-bar');
    if (!el || !passHunterReady) return;

    const climbedIds = Object.keys(passDiscoveries);
    const total = coloradoPasses.length;
    const pct = total ? ((climbedIds.length / total) * 100).toFixed(0) : '0';

    let highest = null;
    for (const id of climbedIds) {
        const p = passById(id);
        if (p && (!highest || p.ele > highest.ele)) highest = p;
    }

    el.innerHTML = `
        <div class="county-stat-item">
            <span class="county-stat-number">${climbedIds.length}</span>
            <span class="county-stat-label">Passes Climbed</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${total}</span>
            <span class="county-stat-label">Total CO Passes</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${highest ? highest.ele.toLocaleString() + ' ft' : '—'}</span>
            <span class="county-stat-label">Highest Climbed${highest
                ? `<br><span class="mh-sublabel">${escHtml(highest.name)}</span>`
                : ''}</span>
        </div>
        <div class="county-stat-item">
            <span class="county-stat-number">${pct}%</span>
            <span class="county-stat-label">Complete</span>
        </div>`;

    renderRecentPasses();
    renderHighestPasses();
    renderHighestRideElev();
    renderRideElevGain();
}

const passSortState = { col: 'date', dir: 'desc' };

function renderRecentPasses() {
    const el = document.getElementById('pass-recent-table');
    if (!el) return;
    if (!Object.keys(passDiscoveries).length) {
        el.innerHTML = '<p class="no-location-note" style="margin:8px 0">No Colorado passes climbed yet — go ride one!</p>';
        return;
    }

    let rows = Object.entries(passDiscoveries)
        .map(([id, disc]) => ({ pass: passById(id), disc }))
        .filter(r => r.pass);

    rows.sort((a, b) => {
        const dir = passSortState.dir === 'asc' ? 1 : -1;
        switch (passSortState.col) {
            case 'pass': return dir * a.pass.name.localeCompare(b.pass.name);
            case 'elevation': return dir * (a.pass.ele - b.pass.ele);
            case 'activity': return dir * (a.disc.actName || '').localeCompare(b.disc.actName || '');
            case 'date': {
                const cmp = (a.disc.date || '').localeCompare(b.disc.date || '');
                if (cmp !== 0) return dir * cmp;
                return dir * ((a.disc.actId || 0) - (b.disc.actId || 0));
            }
            default: return 0;
        }
    });

    const headers = [
        { label: 'Pass', col: 'pass' },
        { label: 'Elevation', col: 'elevation' },
        { label: 'First Climbed By', col: 'activity' },
        { label: 'Date', col: 'date' },
    ];

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label, col }) => {
        const th = document.createElement('th');
        const isActive = passSortState.col === col;
        th.classList.add('sortable');
        if (isActive) th.classList.add('sort-active');
        const indicator = document.createElement('span');
        indicator.className = 'sort-indicator';
        indicator.textContent = isActive ? (passSortState.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';
        th.appendChild(document.createTextNode(label));
        th.appendChild(indicator);
        th.addEventListener('click', () => {
            if (passSortState.col === col) {
                passSortState.dir = passSortState.dir === 'asc' ? 'desc' : 'asc';
            } else {
                passSortState.col = col;
                passSortState.dir = (col === 'pass' || col === 'activity') ? 'asc' : 'desc';
            }
            renderRecentPasses();
        });
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    for (const { pass, disc } of rows) {
        const href = disc.actId ? `https://www.strava.com/activities/${disc.actId}` : null;
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${escHtml(pass.name)}${pass.road ? ` <span class="mh-sublabel">${escHtml(pass.road)}</span>` : ''}</td>
            <td>${pass.ele.toLocaleString()} ft <span class="mh-ele-m">(${ftToM(pass.ele).toLocaleString()}m)</span></td>
            <td>${href
                ? `<a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(disc.actName)}</a>`
                : escHtml(disc.actName || '—')}</td>
            <td>${disc.date ? formatActivityDate(disc.date) : '—'}</td>`;
        tbody.appendChild(tr);
    }
    table.appendChild(tbody);

    const existing = el.querySelector('.collapsible-body');
    const wasOpen = existing ? existing.style.display !== 'none' : false;
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`Recently Climbed (${rows.length})`, wrapper, { collapsed: !wasOpen }));
}

const highestPassesSortState = { col: 'elevation', dir: 'desc' };

function renderHighestPasses() {
    const el = document.getElementById('pass-highest-table');
    if (!el) return;

    const rows = Object.entries(passDiscoveries)
        .map(([id, disc]) => ({ pass: passById(id), disc }))
        .filter(r => r.pass);

    rows.sort((a, b) => {
        const dir = highestPassesSortState.dir === 'asc' ? 1 : -1;
        switch (highestPassesSortState.col) {
            case 'pass': return dir * a.pass.name.localeCompare(b.pass.name);
            case 'road': return dir * (a.pass.road || '').localeCompare(b.pass.road || '');
            case 'elevation': return dir * (a.pass.ele - b.pass.ele);
            case 'date': return dir * (a.disc.date || '').localeCompare(b.disc.date || '');
            default: return 0;
        }
    });

    if (!rows.length) { el.innerHTML = ''; return; }

    const headers = [
        { label: '#', col: null },
        { label: 'Pass', col: 'pass' },
        { label: 'Road', col: 'road' },
        { label: 'Elevation', col: 'elevation' },
        { label: 'First Climbed', col: 'date' },
    ];

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label, col }) => {
        const th = document.createElement('th');
        if (col) {
            const isActive = highestPassesSortState.col === col;
            th.classList.add('sortable');
            if (isActive) th.classList.add('sort-active');

            const indicator = document.createElement('span');
            indicator.className = 'sort-indicator';
            indicator.textContent = isActive ? (highestPassesSortState.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';

            th.appendChild(document.createTextNode(label));
            th.appendChild(indicator);
            th.addEventListener('click', () => {
                if (highestPassesSortState.col === col) {
                    highestPassesSortState.dir = highestPassesSortState.dir === 'asc' ? 'desc' : 'asc';
                } else {
                    highestPassesSortState.col = col;
                    highestPassesSortState.dir = (col === 'pass' || col === 'road') ? 'asc' : 'desc';
                }
                renderHighestPasses();
            });
        } else {
            th.textContent = label;
        }
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    rows.forEach(({ pass, disc }, i) => {
        const href = disc.actId ? `https://www.strava.com/activities/${disc.actId}` : null;
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${i + 1}</td>
            <td>${escHtml(pass.name)}</td>
            <td>${escHtml(pass.road || '—')}</td>
            <td>${pass.ele.toLocaleString()} ft <span class="mh-ele-m">(${ftToM(pass.ele).toLocaleString()}m)</span></td>
            <td>${href
                ? `<a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(disc.actName)}</a>`
                : escHtml(disc.actName || '—')}
                ${disc.date ? `<div class="activity-popup-date">${formatActivityDate(disc.date)}</div>` : ''}
            </td>`;
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);

    const existing = el.querySelector('.collapsible-body');
    const wasOpen = existing ? existing.style.display !== 'none' : false;
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`Highest Passes Climbed (${rows.length})`, wrapper, { collapsed: !wasOpen }));
}

const rideLeaderboardSortState = {};

// Shared renderer for the two ride leaderboards. `metric` picks the slim field
// (`eh` = high point, `e` = elevation gain); rides without a value for it are
// dropped. One row per activity, so each ride contributes at most once.
function renderRideElevLeaderboard({ elId, metric, valueLabel, title }) {
    const el = document.getElementById(elId);
    if (!el) return;

    const state = rideLeaderboardSortState[elId] || (rideLeaderboardSortState[elId] = { col: 'value', dir: 'desc' });

    // Leaderboard membership (top N) is always by metric; the sort state only
    // reorders the rows already selected for display.
    const rows = currentSlim
        .filter(a => PASS_ACTIVITY_TYPES.has(a.t) && typeof a[metric] === 'number' && a[metric] > 0)
        .sort((a, b) => b[metric] - a[metric])
        .slice(0, RIDE_LEADERBOARD_LIMIT);

    if (!rows.length) { el.innerHTML = ''; return; }

    rows.sort((a, b) => {
        const dir = state.dir === 'asc' ? 1 : -1;
        switch (state.col) {
            case 'activity': return dir * (a.n || '').localeCompare(b.n || '');
            case 'type': return dir * typeLabel(a.t).localeCompare(typeLabel(b.t));
            case 'value': return dir * (a[metric] - b[metric]);
            case 'date': return dir * (a.d || '').localeCompare(b.d || '');
            default: return 0;
        }
    });

    const headers = [
        { label: '#', col: null },
        { label: 'Activity', col: 'activity' },
        { label: 'Type', col: 'type' },
        { label: valueLabel, col: 'value' },
        { label: 'Date', col: 'date' },
    ];

    const table = document.createElement('table');
    table.className = 'travel-table';

    const thead = document.createElement('thead');
    const headerRow = document.createElement('tr');
    headers.forEach(({ label, col }) => {
        const th = document.createElement('th');
        if (col) {
            const isActive = state.col === col;
            th.classList.add('sortable');
            if (isActive) th.classList.add('sort-active');

            const indicator = document.createElement('span');
            indicator.className = 'sort-indicator';
            indicator.textContent = isActive ? (state.dir === 'asc' ? ' ▲' : ' ▼') : ' ⇅';

            th.appendChild(document.createTextNode(label));
            th.appendChild(indicator);
            th.addEventListener('click', () => {
                if (state.col === col) {
                    state.dir = state.dir === 'asc' ? 'desc' : 'asc';
                } else {
                    state.col = col;
                    state.dir = (col === 'activity' || col === 'type') ? 'asc' : 'desc';
                }
                renderRideElevLeaderboard({ elId, metric, valueLabel, title });
            });
        } else {
            th.textContent = label;
        }
        headerRow.appendChild(th);
    });
    thead.appendChild(headerRow);
    table.appendChild(thead);

    const tbody = document.createElement('tbody');
    rows.forEach((a, i) => {
        const href = a.i ? `https://www.strava.com/activities/${a.i}` : null;
        const m = a[metric];
        const tr = document.createElement('tr');
        tr.innerHTML = `
            <td>${i + 1}</td>
            <td>${href
                ? `<a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(a.n || 'Untitled')}</a>`
                : escHtml(a.n || 'Untitled')}</td>
            <td>${escHtml(typeLabel(a.t))}</td>
            <td>${mToFt(m).toLocaleString()} ft <span class="mh-ele-m">(${Math.round(m).toLocaleString()}m)</span></td>
            <td>${a.d ? formatActivityDate(a.d) : '—'}</td>`;
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);

    const existing = el.querySelector('.collapsible-body');
    const wasOpen = existing ? existing.style.display !== 'none' : false;
    const wrapper = document.createElement('div');
    wrapper.className = 'table-scroll-wrapper';
    wrapper.appendChild(table);
    initScrollHint(wrapper);
    el.innerHTML = '';
    el.appendChild(makeCollapsible(`${title} (Top ${rows.length})`, wrapper, { collapsed: !wasOpen }));
}

// Leaderboard of the highest high point reached on a ride (elev_high), backfilled
// per-ride from Strava detail calls. Empty until the backfill starts landing.
function renderHighestRideElev() {
    renderRideElevLeaderboard({
        elId: 'pass-highest-ride-table',
        metric: 'eh',
        valueLabel: 'High Point',
        title: 'Highest Elevation Rides',
    });
}

// Leaderboard of the rides with the most elevation gain (total_elevation_gain).
function renderRideElevGain() {
    renderRideElevLeaderboard({
        elId: 'pass-ride-gain-table',
        metric: 'e',
        valueLabel: 'Elev. Gain',
        title: 'Most Elevation Gain Rides',
    });
}

// Strava's bulk activity list omits each ride's high point (elev_high), so we
// fetch it per-ride via the worker's detail-backed backfill endpoint. The worker
// processes a small batch per call and persists results to KV; we loop until
// done (or Strava rate-limits us), merging high points into currentSlim and
// re-rendering the leaderboard as they arrive. Progress survives reloads.
async function backfillRideElev() {
    if (rideElevBackfilling) return;
    // Pulls per-ride detail from Strava (the owner's API quota) and is a
    // protected endpoint, so only run it when logged in as admin.
    if (!isLoggedIn()) return;
    const needsAny = currentSlim.some(a => PASS_ACTIVITY_TYPES.has(a.t) && a.i && a.eh === undefined);
    if (!needsAny) return;

    rideElevBackfilling = true;
    try {
        const byId = new Map(currentSlim.map(a => [a.i, a]));
        while (true) {
            let data;
            try {
                const res = await adminPost('/activities/backfill-elev');
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                data = await res.json();
            } catch (err) {
                dbg(`Ride elev backfill error: ${err.message}`);
                break;
            }

            for (const { i, eh } of (data.updated || [])) {
                const a = byId.get(i);
                if (a) a.eh = eh;
            }
            if (data.updated && data.updated.length) renderHighestRideElev();

            if (data.rateLimited) {
                dbg('Ride elev backfill: Strava rate-limited — will resume next load');
                break;
            }
            if (!data.remaining) {
                dbg('Ride elev backfill: complete');
                break;
            }
            // Pace calls so the batch of detail fetches doesn't burn the rate budget too fast
            await new Promise(r => setTimeout(r, 1500));
        }
    } finally {
        rideElevBackfilling = false;
    }
}

function renderPassMap() {
    if (!passHunterReady) {
        setPassStatus('Pass data not ready yet — try again in a moment.');
        return;
    }

    passMapInstance = L.map('pass-map', {
        tap: false,  // avoid Leaflet's synthetic-click delay, which breaks the fullscreen gesture on mobile
        fullscreenControl: true,
        fullscreenControlOptions: { position: 'topleft' },
    }).setView([39.2, -106.0], 7);

    passMapIsDark = true;  // setupStravaBasemaps defaults to the dark basemap
    setupStravaBasemaps(passMapInstance, {
        onThemeChange: (isDark) => { passMapIsDark = isDark; restyleUnclimbedPasses(); },
    });
    new LocationControl().addTo(passMapInstance);

    passUnclimbedMarkers = [];
    for (const pass of coloradoPasses) {
        const disc    = passDiscoveries[pass.id];
        const climbed = !!disc;
        const href    = disc?.actId ? `https://www.strava.com/activities/${disc.actId}` : null;

        // Popup heading uses a fixed readable colour (the popup background is
        // always dark); only the on-map marker swaps to dark grey on light tiles.
        const headColor = climbed ? '#4CAF50' : '#aaa';
        const marker = L.circleMarker([pass.lat, pass.lng], {
            radius: climbed ? 7 : 5,
            color:       climbed ? '#4CAF50' : faintStroke(passMapIsDark),
            fillColor:   climbed ? '#4CAF50' : faintFill(passMapIsDark),
            fillOpacity: climbed ? 0.85 : 0.5,
            weight: climbed ? 2 : 1,
        }).bindPopup(`
            <div class="activity-popup-inner">
                <div class="activity-popup-type" style="color:${headColor}">
                    ▲ ${pass.ele.toLocaleString()} ft (${ftToM(pass.ele).toLocaleString()}m)${pass.road ? ` · ${escHtml(pass.road)}` : ''}
                </div>
                <div class="activity-popup-name">${escHtml(pass.name)}</div>
                <div class="activity-popup-date">
                    ${climbed
                        ? `Climbed ${disc.date ? formatActivityDate(disc.date) : ''}
                           ${href ? `<br><a class="activity-popup-link" href="${escHtml(href)}" target="_blank" rel="noopener">${escHtml(disc.actName)}</a>` : ''}`
                        : 'Not yet climbed'}
                </div>
            </div>`, { className: 'activity-popup' });
        marker.addTo(passMapInstance);
        if (!climbed) passUnclimbedMarkers.push(marker);
    }

    passMapInitialized = true;
    setPassStatus('');
}

// Re-color not-yet-climbed pass markers when the basemap switches dark↔light.
function restyleUnclimbedPasses() {
    passUnclimbedMarkers.forEach(m => m.setStyle({
        color:     faintStroke(passMapIsDark),
        fillColor: faintFill(passMapIsDark),
    }));
}

async function resetPassData() {
    if (!confirm('Clear cached Colorado pass progress? It will be re-detected from your rides.')) return;
    try { await adminPost('/passes/reset'); } catch {}
    passDiscoveries = {};
    passProcessedIds = new Set();
    passHunterReady = false;
    passMapInitialized = false;
    if (passMapInstance) { passMapInstance.remove(); passMapInstance = null; }
    dbg('Pass cache cleared — re-initialising…');
    initPassHunter().catch(err => dbg(`Pass reset error: ${err.message}`));
}

// ── StatsHunters embed ────────────────────────────────────────────────────────
// The shared StatsHunters map used to live on its own page; it is now the last
// collapsible section here. The iframe src is only set the first time the
// section is opened, so the external embed costs nothing on page load.

function toggleStatshunters(forceOpen = false) {
    // Kept inside the function (rather than as a module-level const) so the
    // embed still opens if Leaflet failed to load and stopped this file's
    // top-level evaluation early — nothing here needs a map.
    const SHARE_URL = 'https://statshunters.com/share/052d5a08ff97';

    const section = document.getElementById('statshunters-section');
    const btn = document.getElementById('statshunters-toggle-btn');
    if (!section) return;

    const opening = forceOpen || section.style.display === 'none';
    section.style.display = opening ? 'block' : 'none';
    if (btn) btn.textContent = opening ? 'Hide map' : 'Show map';

    const frame = document.getElementById('statshunters-frame');
    if (opening && frame && !frame.src) {
        setStatshuntersStatus('Loading StatsHunters…');
        frame.addEventListener('load', () => setStatshuntersStatus(''), { once: true });
        frame.src = SHARE_URL;
    }
}

// Fullscreen the wrapper rather than the iframe so our own element controls the
// sizing; opening the section first means the button works while it is closed.
function statshuntersFullscreen() {
    const wrap = document.getElementById('statshunters-embed');
    if (!wrap) return;
    if (document.fullscreenElement) {
        document.exitFullscreen();
        return;
    }
    toggleStatshunters(true);
    wrap.requestFullscreen?.();
}

// iPhone Safari can't fullscreen an element (only videos), so there the button
// would do nothing; hide it rather than leave a dead control.
document.addEventListener('DOMContentLoaded', () => {
    const btn = document.getElementById('statshunters-fullscreen-btn');
    if (btn && !document.documentElement.requestFullscreen) btn.style.display = 'none';
});

function setStatshuntersStatus(msg) {
    const el = document.getElementById('statshunters-status');
    if (el) el.textContent = msg;
}

window.addEventListener('hashchange', openSectionFromHash);

// ── Debug log ─────────────────────────────────────────────────────────────────

const debugLog = [];

function dbg(msg, data = null) {
    const ts = new Date().toLocaleTimeString();
    const entry = { ts, msg, data };
    debugLog.push(entry);

    const list = document.getElementById('debug-log');
    if (!list) return;

    const li = document.createElement('li');
    li.innerHTML = `<span class="dbg-ts">${ts}</span> ${escHtml(msg)}`;
    if (data !== null) {
        const pre = document.createElement('pre');
        pre.className = 'dbg-data';
        pre.textContent = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
        li.appendChild(pre);
    }
    list.appendChild(li);
    list.scrollTop = list.scrollHeight;
}

function toggleDebug() {
    const panel = document.getElementById('debug-panel');
    if (!panel) return;
    panel.hidden = !panel.hidden;
}

function toggleDebugExpand() {
    const log  = document.getElementById('debug-log');
    const btns = document.getElementById('dbg-action-btns');
    const lbl  = document.getElementById('dbg-expand-lbl');
    if (!log) return;
    const collapsed = log.style.display === 'none';
    log.style.display   = collapsed ? '' : 'none';
    if (btns) btns.style.display = collapsed ? 'flex' : 'none';
    if (lbl)  lbl.textContent    = collapsed ? '▾' : '▸';
}

function renderDebugPanel() {
    const existing = document.getElementById('debug-panel');
    if (existing) return; // already rendered

    const panel = document.createElement('div');
    panel.id = 'debug-panel';
    panel.hidden = true;
    panel.innerHTML = `
        <div class="dbg-header" onclick="toggleDebugExpand()" style="cursor:pointer" title="Click to expand / collapse">
            <strong>Debug Log <span id="dbg-expand-lbl">▸</span></strong>
            <div id="dbg-action-btns" style="display:none;gap:6px" onclick="event.stopPropagation()">
                <button class="dbg-clear" onclick="resetGeoCache()" title="Clear geocoded location data — forces full re-geocode">Reset geo cache</button>
                <button class="dbg-clear" onclick="resetCountyData()" title="Clear county detection results — forces full re-detection">Reset counties</button>
                <button class="dbg-clear" onclick="resetEcoregionData()" title="Clear ecoregion detection results — forces full re-detection">Reset ecoregions</button>
                <button class="dbg-clear" onclick="resetTileData()" title="Clear tile detection results — forces full re-detection">Reset tiles</button>
                <button class="dbg-clear" onclick="resetCityData()" title="Clear city road cache from localStorage — forces fresh Overpass fetch">Reset city</button>
                <button class="dbg-clear" onclick="resetTrailData()" title="Clear trail network cache from localStorage — forces fresh Overpass fetch">Reset trails</button>
                <button class="dbg-clear" onclick="resetMountainData()" title="Clear mountain peak cache from localStorage — forces fresh Overpass fetch">Reset mountains</button>
                <button class="dbg-clear" onclick="resetPassData()" title="Clear Colorado pass progress — forces full re-detection from rides">Reset passes</button>
                <button class="dbg-clear" onclick="document.getElementById('debug-log').innerHTML=''">Clear log</button>
            </div>
        </div>
        <ul id="debug-log" style="display:none"></ul>
    `;
    document.body.appendChild(panel);

    // On phones the filter drawer stops above this panel; the CSS needs its height.
    if (window.ResizeObserver) {
        new ResizeObserver(() => {
            document.documentElement.style.setProperty('--debug-panel-h', `${panel.offsetHeight}px`);
        }).observe(panel);
    }
}

// ── Status / cache helpers ────────────────────────────────────────────────────

function setStatus(msg) {
    const el = document.getElementById('loading-status');
    if (el) el.textContent = msg;
}

function hideLoader() {
    const el = document.getElementById('loading-section');
    if (el) el.style.display = 'none';
}

// Tell other UI (the app's Home header, js/app.js) how the first load is
// going: a 'stravaload' event on document with detail.state 'loading' (a Retry
// started) | 'loaded' (activities rendered, also after a sync) | 'error'.
function notifyLoadState(state) {
    document.dispatchEvent(new CustomEvent('stravaload', { detail: { state } }));
}

// The first load failed (offline, worker unreachable): stop the spinner and
// offer Retry in the loader. The technical reason stays in the debug log and
// the console. Does nothing once the page has rendered (the loader is hidden).
function showLoadError() {
    const el = document.getElementById('loading-section');
    if (!el || el.style.display === 'none') return;
    el.classList.add('load-failed');
    setStatus('Could not load activities. Check your connection and try again.');
    if (!document.getElementById('load-retry-btn')) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.id = 'load-retry-btn';
        btn.className = 'cache-refresh-btn load-retry-btn';
        btn.textContent = 'Retry';
        btn.addEventListener('click', retryLoad);
        el.appendChild(btn);
    }
    notifyLoadState('error');
}

function retryLoad() {
    if (pipelineRunning) return;
    const el = document.getElementById('loading-section');
    if (el) el.classList.remove('load-failed');
    document.getElementById('load-retry-btn')?.remove();
    setStatus('Loading activities…');
    notifyLoadState('loading');
    runPipeline(false);
}

function relativeTime(ts) {
    const diff = Date.now() - ts;
    const mins = Math.floor(diff / 60000);
    const hours = Math.floor(mins / 60);
    const days = Math.floor(hours / 24);
    if (days > 0) return `${days}d ago`;
    if (hours > 0) return `${hours}h ago`;
    if (mins > 0) return `${mins}m ago`;
    return 'just now';
}

function setCacheInfo(gpsCount, total, syncedAt) {
    lastSyncedAt = syncedAt;
    notifySyncState();
    const el = document.getElementById('cache-info');
    if (!el) return;
    const gpsNote = total > 0 ? ` · ${gpsCount.toLocaleString()} with GPS` : '';
    const syncNote = syncedAt ? `Synced ${relativeTime(syncedAt)}` : 'Never synced';
    // Admin controls (force-sync + debug) only show when logged in; everyone else
    // sees just a small lock to log in. The worker enforces the real protection.
    // While a sync is in flight the button shows a disabled "Syncing…" state — a
    // full refresh re-fetches every page from Strava, so it's not instant.
    const syncBtn = syncing
        ? `<button class="cache-refresh-btn" id="refresh-btn" disabled>⏳ ${rebuilding ? 'Rebuilding…' : syncFull ? 'Full sync…' : 'Syncing…'}</button>`
        : `<button class="cache-refresh-btn" id="refresh-btn" title="Fetch your newest activities from Strava">Sync now</button>
           <button class="cache-refresh-btn" id="full-sync-btn" title="Fetch every activity again, to pick up edits or deletions of older ones (the nightly sync does this too)">Full sync</button>`;
    // In user mode the bar has the sync control only (see IS_USER_MODE).
    let controls;
    if (IS_USER_MODE) {
        controls = isLoggedIn() ? syncBtn : '';
    } else if (isLoggedIn()) {
        controls = `${syncBtn}
           <button class="cache-refresh-btn dbg-toggle-btn" onclick="toggleDebug()">Debug</button>
           <button class="cache-refresh-btn" onclick="adminLogout()" title="Log out of admin">Log out</button>`;
    } else {
        controls = `<button class="cache-refresh-btn" onclick="adminLogin()" title="Admin login" aria-label="Admin login">🔒</button>`;
    }
    // A full-width progress bar (its own flex row) while syncing, or a transient
    // result line once a sync finishes.
    let extra = '';
    if (rebuilding) {
        // One long request with no progress to report.
        extra = `<span class="sync-result" role="status">Rebuilding from Strava — fetching every activity again…</span>`;
    } else if (syncing) {
        const pct = syncProgress?.pct ?? 0;
        extra = `<div class="sync-progress"><div class="sync-progress-fill" id="sync-progress-fill" style="width:${pct}%"></div></div>`;
    } else if (lastSyncResult) {
        extra = `<span class="sync-result">${escHtml(lastSyncResult)}</span>`;
        // Only for someone the worker will accept (owner password or, in user
        // mode, the person's session token); never for anonymous visitors.
        if (rebuildOffered && isLoggedIn()) {
            extra += `<button type="button" class="cache-refresh-btn" id="rebuild-btn" title="Fetch every activity again and replace the stored list">Rebuild from Strava</button>`;
        }
    }
    el.innerHTML = `
        <span class="cache-meta">${total.toLocaleString()} activities${gpsNote} · ${syncNote}</span>
        ${controls}
        ${extra}
    `;
    document.getElementById('refresh-btn')?.addEventListener('click', () => runManualSync());
    document.getElementById('full-sync-btn')?.addEventListener('click', () => runManualSync({ full: true }));
    document.getElementById('rebuild-btn')?.addEventListener('click', () => runRebuild());
}

// The way out of a sync the worker's shrink guard refused ("list shrank…"):
// POST /activities/rebuild fetches the whole list again and stores it whatever
// its size (the worker keeps the stored list if Strava answers with nothing).
// One plain request (no progress stream) that answers with the same record as
// a finished sync, so it is rendered the way runPipeline renders a sync.
async function runRebuild() {
    if (syncing || pipelineRunning || !isLoggedIn()) return;
    // The worker also clears every ride's stored high point (`eh`). The owner's
    // page fetches them again (backfillRideElev, one Strava call per ride);
    // user mode has no backfill, so there they are gone.
    const highPoints = IS_USER_MODE
        ? (currentSlim.some(a => a.eh !== undefined) ? ' Stored ride high points are lost.' : '')
        : ' Ride high points are fetched again after (one Strava call per ride).';
    if (!confirm(`Rebuild from Strava?\n\nThis fetches every activity again and replaces the stored list, even if the new list is much shorter.${highPoints} It can take a minute or more.`)) return;
    syncing = true;
    rebuilding = true;
    pipelineRunning = true;
    syncProgress = null;
    lastSyncResult = null;
    rebuildOffered = false;
    try {
        refreshAdminUI();
        dbg('POST /activities/rebuild — fetching every activity from Strava…');
        const res = await adminPost('/activities/rebuild');
        if (!res.ok) throw new Error(res.status === 401 ? 'not authorised' : `worker error ${res.status}`);
        const data = await res.json();
        if (!Array.isArray(data.slim)) throw new Error('unexpected answer from the worker');
        if (data.skipped) throw new Error(`${data.skipped} — kept the stored activities`);
        dbg(`Rebuild complete — ${data.total} activities`);
        cachedPolylines = null;
        await geocodeAndRender(data.slim, data.total, data.syncedAt, currentCache);
        refreshOpenMapHunters();
        lastSyncResult = `Rebuilt — ${Number(data.total).toLocaleString()} activities`;
    } catch (err) {
        dbg(`ERROR: rebuild — ${err.message}`);
        console.error(err);
        lastSyncResult = `Rebuild failed: ${err.message}`;
        rebuildOffered = true; // leave the action there to try again
    } finally {
        syncing = false;
        rebuilding = false;
        pipelineRunning = false;
        refreshAdminUI();
        if (lastSyncResult && !rebuildOffered) {
            const shown = lastSyncResult;
            setTimeout(() => {
                if (lastSyncResult === shown) { lastSyncResult = null; refreshAdminUI(); }
            }, 8000);
        }
    }
}

// Manual force-sync wrapper that drives the button's in-flight state so the user
// gets visual feedback (the full refresh takes several seconds). With `join` it
// follows a sync that is already running instead of starting one; `after` is a
// promise to wait for first (the initial load), with the bar already showing.
let syncTask = null;
function runManualSync({ join = false, after = null, fetched = 0, full = false } = {}) {
    if (syncTask) return syncTask;
    if (rebuilding) return Promise.resolve(); // runRebuild owns the sync state
    if (offlineNow()) return Promise.resolve(); // no signal: Home shows why
    syncing = true;
    syncFull = full;
    syncProgress = { fetched, pct: 0 };
    lastSyncResult = null;
    rebuildOffered = false;
    refreshAdminUI(); // repaint the button as "Syncing…" with the progress bar
    syncTask = (async () => {
        try {
            if (after) await after;
            if (fetched) updateSyncProgress(fetched, currentTotal || 0);
            await runPipeline(true, { join, full });
        } finally {
            syncing = false;
            syncFull = false;
            syncProgress = null;
            syncTask = null;
            refreshAdminUI(); // back to "Sync now", showing the result line + "Synced just now"
            // Clear the transient result line after a few seconds; a refused
            // sync stays, with its "Rebuild from Strava" action.
            if (lastSyncResult && !rebuildOffered) {
                const shown = lastSyncResult;
                setTimeout(() => {
                    if (lastSyncResult === shown) { lastSyncResult = null; refreshAdminUI(); }
                }, 8000);
            }
        }
    })();
    return syncTask;
}

// ── Init ──────────────────────────────────────────────────────────────────────

// Render immediately with cached data, then geocode missing cells in background
async function geocodeAndRender(slim, total, syncedAt, cache) {
    setCacheInfo(slim.length, total, syncedAt);

    const cellKeys = [...new Set(slim.map(a => gridKey(a.l)))];
    dbg(`Unique grid cells: ${cellKeys.length} (from ${slim.length} GPS activities)`);

    let hits = 0, needCountry = 0, needSubdiv = 0;
    cellKeys.forEach(k => {
        const v = cache[k];
        if (!v || !v.c || v.c === 'Unknown' || v.b) needCountry++;
        else if (needsSubdivision(v)) needSubdiv++;
        else hits++;
    });
    dbg(`Geo cache: ${hits} good, ${needCountry} need country, ${needSubdiv} need subdivision`);

    // Render immediately with whatever we have cached
    hideLoader();
    currentSlim = slim;
    currentTotal = total;
    currentCache = cache;
    notifyLoadState('loaded');

    const { countries, subdivisions } = buildData(slim, cache);
    const subCounts = SUBDIVISION_CONFIG
        .filter(cfg => Object.keys(subdivisions[cfg.id] ?? {}).length > 0)
        .map(cfg => `${cfg.flag} ${Object.keys(subdivisions[cfg.id]).length}`);
    dbg(`Countries: ${Object.keys(countries).sort().join(', ')}`);
    dbg(`Subdivisions: ${subCounts.join(', ') || 'none'}`);

    renderFilters();
    // Through applyFilters, so filters remembered from the last visit apply
    // from the first paint.
    applyFilters();
    renderOverviewStats();
    dbg('Render complete');

    // A section opened (overview card / deep link) before the activities
    // arrived can initialise now.
    if (pendingSectionOpen) {
        const key = pendingSectionOpen;
        pendingSectionOpen = null;
        openHunterSection(key, { smooth: false, settle: true });
    }

    // Mountain Hunter — runs in background after main UI paints
    setTimeout(() => initMountainHunter().catch(err => dbg(`Mountain Hunter bg error: ${err.message}`)), 400);

    // Pass Hunter — cheap (no Overpass), runs in background after main UI paints
    setTimeout(() => initPassHunter().catch(err => dbg(`Pass Hunter bg error: ${err.message}`)), 500);

    // Geocode missing cells in background, re-render if anything resolved
    if (needCountry > 0 || needSubdiv > 0) {
        geocodeInBackground(cellKeys, cache, slim, total);
    }

    return cache;
}

// Background geocoding — runs after the initial render so the page feels instant
async function geocodeInBackground(cellKeys, cache, slim, total) {
    if (await placeCellsByBoundary(cellKeys, cache)) {
        await saveGeoToWorker(cache);
        rerenderGeo(cache);
    }
    const { cache: updatedCache, modified } = await geocodeAll(cellKeys, cache);
    if (!modified) return;

    await saveGeoToWorker(updatedCache);
    dbg('Background geocoding done — re-rendering with updated data');
    rerenderGeo(updatedCache);
}

// Re-render the place-based tables and maps once more cells are known.
function rerenderGeo(cache) {
    currentCache = cache;
    applyFilters();
    rebuildOpenRegionMaps();
}

// ── Post-sync hunter refresh ───────────────────────────────────────────────────
// When a manual / cooldown sync pulls in new activities, any hunter the user has
// open should recompute against the new data. Mountain & Pass refresh through
// their own init (fired from geocodeAndRender, now reprocessing-aware). The
// map-based hunters below are torn down and rebuilt — their detection is
// incremental (processedIds), so the only real cost is redrawing the map — with
// the user's current pan/zoom preserved so the view doesn't jump.

async function resyncMapHunter(getMap, teardown, init) {
    const map = getMap();
    if (!map) return;
    const center = map.getCenter(), zoom = map.getZoom();
    teardown();
    try {
        await init();
    } catch (err) {
        dbg(`Hunter resync error: ${err.message}`);
        return;
    }
    const fresh = getMap();
    if (fresh) fresh.setView(center, zoom, { animate: false });
}

function refreshOpenMapHunters() {
    if (countyMapInitialized) {
        resyncMapHunter(() => countyMap,
            () => { countyMap.remove(); countyMap = null; countyMapInitialized = false; },
            () => initOnce('county', initCountyMap));
    }
    if (parkMapInitialized) {
        resyncMapHunter(() => parkMap,
            () => { parkMap.remove(); parkMap = null; parkMapInitialized = false; },
            () => initOnce('park', initParkMap));
    }
    if (metroMapInitialized) {
        resyncMapHunter(() => metroMap,
            () => { metroMap.remove(); metroMap = null; metroMapInitialized = false; },
            () => initOnce('metro', initMetroMap));
    }
    if (tileMapInitialized) {
        resyncMapHunter(() => tileMap,
            () => { tileMap.remove(); tileMap = null; tileMapInitialized = false; tileGridLayer = null; },
            () => initOnce('tile', initTileMap));
    }
    if (cityMapInitialized) {
        resyncMapHunter(() => cityMap,
            () => {
                cityMap.remove(); cityMap = null; cityMapInitialized = false;
                cityNodeLayer = null; cityActivityLayer = null;
                cityNodesVisible = false; cityActivitiesVisible = false;
            },
            initCityMap);
    }
    if (trailMapInitialized) {
        resyncMapHunter(() => trailMap,
            () => {
                trailMap.remove(); trailMap = null; trailMapInitialized = false;
                trailNodeLayers = []; trailActivityLayer = null;
                trailNodesVisible = false; trailActivitiesVisible = false;
                trailCompletedWays = []; trailWayLayers = [];
                deactivatedTrailSurfaces.clear();
            },
            initTrailMap);
    }
    if (mapInitialized && stravaMap) {
        resyncMapHunter(() => stravaMap,
            () => { stravaMap.remove(); stravaMap = null; mapInitialized = false; mapLayers = []; },
            () => initOnce('activity-map', initMap));
    }
    rebuildOpenRegionMaps();
}

// Region maps recolour themselves whenever renderSubdivisions runs, but their
// route overlay (routes starting in the country) and name→polygon resolution
// are built once at init, so an open one needs rebuilding after a sync or once
// more start points have been placed.
function rebuildOpenRegionMaps() {
    SUBDIVISION_CONFIG.forEach(cfg => {
        if (!regionMaps[cfg.id]?.layer) return;
        resyncMapHunter(() => regionMaps[cfg.id]?.map,
            () => { regionMaps[cfg.id].map.remove(); delete regionMaps[cfg.id]; },
            () => initRegionMap(cfg));
    });
}

let pipelineRunning = false;  // prevent concurrent pipeline runs

// `join` (with forceSync): follow a sync that is already running rather than
// start one, and skip the initial load — the page has just loaded.
async function runPipeline(forceSync = false, { join = false, full = false } = {}) {
    if (pipelineRunning) {
        dbg(`Pipeline skipped — already running (requested ${forceSync ? 'force-sync' : 'load'})`);
        return;
    }
    pipelineRunning = true;
    try {
        dbg(`Pipeline start — mode: ${forceSync ? (join ? 'join sync' : 'force-sync') : 'load'}`);
        let cache = currentCache;
        if (!join) cache = await loadAndRender();

        // Routine syncs are now handled server-side by the worker's cron trigger,
        // so the page no longer auto-syncs on load. Only a manual force-sync (the
        // admin "Sync now" button) hits Strava from here.
        if (forceSync) {
            dbg('Syncing with Strava (manual)…');
            const result = await syncWithWorker({ join, full });
            if (result.unchanged) {
                dbg('Sync had already finished and this page shows its result');
                return;
            }
            // A full-refresh sync returns authoritative data, so always re-render:
            // edits (renames, corrected elevation) and deletions change the data
            // even when there are zero brand-new activities. The shared polyline
            // cache is dropped so overlays/coverage stay index-aligned with the
            // rebuilt currentSlim; geocodeAndRender re-fires Mountain & Pass (which
            // reprocess when already initialised).
            const data = await syncedActivities(result);
            if (!data) {
                // Nothing changed since the list this page shows: no redraw.
                dbg('No activity changes — keeping the current view');
                setCacheInfo(currentSlim.length, result.total ?? currentTotal, result.syncedAt);
                return;
            }
            dbg(`${result.newActivities} new — refreshing view`);
            cachedPolylines = null;
            if (Array.isArray(data.indoor)) currentIndoor = data.indoor;
            cache = await geocodeAndRender(data.slim, data.total, data.syncedAt, cache);
            // Rebuild any open map-based hunter against the refreshed activities.
            refreshOpenMapHunters();
        }

    } catch (err) {
        dbg(`ERROR: ${err.message}`);
        showLoadError();
        // The loader is gone once the page has rendered, so put a failed sync
        // where the button is.
        if (forceSync) lastSyncResult = `Sync failed: ${err.message}`;
        console.error(err);
    } finally {
        pipelineRunning = false;
    }
}

// The activity lists after a sync. A light sync's answer carries only what
// changed (`changes`, against the list stored at `changes.base`): applied to
// the list this page shows when that's the one it changed, else the whole
// list is fetched. Returns null when nothing changed for this page.
async function syncedActivities(result) {
    if (Array.isArray(result.slim)) return result; // an answer with the whole list
    const ch = result.changes;
    if (!ch || !ch.base || ch.base !== lastSyncedAt) {
        dbg('Sync changes are against another list — loading all activities');
        const fresh = await loadFromWorker();
        return { ...fresh, total: fresh.total ?? result.total };
    }
    const slimCh = ch.slim || [], indoorCh = ch.indoor || [], removed = ch.removed || [];
    if (!slimCh.length && !indoorCh.length && !removed.length) return null;
    const apply = (list, changed) => {
        const gone = new Set([...removed, ...changed.map(a => a.i)]);
        // Newest first, as the worker stores them.
        return [...changed, ...list.filter(a => !gone.has(a.i))]
            .sort((a, b) => (b.s || 0) - (a.s || 0));
    };
    dbg(`Applying sync changes: ${slimCh.length} GPS, ${indoorCh.length} indoor, ${removed.length} removed`);
    return {
        slim: apply(currentSlim, slimCh),
        indoor: apply(currentIndoor, indoorCh),
        total: result.total,
        syncedAt: result.syncedAt,
    };
}

// Fetch activities + geo cache from the server and render them; returns the
// geo cache.
async function loadAndRender() {
    const [activityData, geoCache] = await Promise.all([
        loadFromWorker(),
        loadGeoCache()
    ]);

    let { slim, total, syncedAt } = activityData;
    currentIndoor = Array.isArray(activityData.indoor) ? activityData.indoor : [];

    // First-ever load: KV is empty. Automatic syncs run server-side on a
    // cron trigger, but if there's truly nothing cached and an admin is
    // logged in, kick off an initial sync so the page isn't blank.
    if (slim.length === 0 && total === 0 && isLoggedIn()) {
        setStatus('No data yet — running initial sync…');
        dbg('KV empty — triggering initial sync');
        ({ slim, total, syncedAt } = await syncWithWorker());
    }

    // Render with current cached data immediately
    return geocodeAndRender(slim, total, syncedAt, geoCache);
}

document.addEventListener('DOMContentLoaded', () => {
    renderDebugPanel();
    applyAdminVisibility();
    renderOverview();
    openSectionFromHash();
    resumeBackgroundSync(runPipeline(false));
});

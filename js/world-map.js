// World Travel Map: the Map view of world-dashboard.html. js/world-dashboard.js
// loads Leaflet and this file the first time that view is opened, then calls
// initWorldMap() with the countries data it already has.
//
// One map of everywhere I've been, from three sources:
//   • countries — data/countries.json (via TravelAPI) fills the outlines in
//     data/world-countries.geojson (built by scripts/build-world-countries.py)
//   • places    — every visited/climbed point from the travel data files,
//     drawn as markers in toggleable category layers
//     (plus a "Still to visit" layer of bucket list places not yet visited,
//     from js/bucket-lists.js, which counts for nothing else)
//   • routes    — driven highway segments, plus every Strava route, fetched
//     lazily from the worker's /polylines/all (the same store strava.html uses)
//
// Three views share those sources: Countries (filled outlines), Footprint
// (a green wash within N km of every place and route) and Fog of War (the
// world fogged except there). Footprint and Fog are drawn by one canvas layer
// (FootprintLayer below) so thousands of Strava routes stay cheap to redraw.
//
// Basemap switcher + live location come from js/map-controls.js; fluid wheel /
// trackpad zoom from js/fluid-zoom.js.

const WORLD_MAP_WORKER_URL = 'https://strava-worker.justinguyette.workers.dev';

const CONTINENT_KEYS = ['northAmericanCountries', 'southAmericanCountries', 'europeanCountries',
    'africanCountries', 'asianCountries', 'oceaniaCountries'];

const HOME_COUNTRY = 'United States of America';

// Marker categories, in chip order. `symbol`/`color` double as the legend.
// Markers are drawn on a canvas (PlacesLayer): `size` is the marker's box (and
// tap target), `fontPx` its glyph, higher `z` draws on top.
const PLACE_CATEGORIES = [
    { id: 'cities',     label: 'Cities',              symbol: '●', color: '#2196F3', size: 16, fontPx: 14, z: 0 },
    { id: 'highpoints', label: 'Country high points', symbol: '▲', color: '#9C27B0', size: 14, fontPx: 12, z: 1000 },
    { id: 'mountains',  label: 'Mountains',           symbol: '▲', color: '#FF9800', size: 14, fontPx: 11, z: 900 },
    { id: 'parks',      label: 'Parks & landmarks',   symbol: '◆', color: '#00897B', size: 14, fontPx: 12, z: 800 },
    // Bucket list places not yet visited (js/bucket-lists.js). Off until
    // switched on, and never counted as being somewhere (fills, footprint).
    { id: 'todo',       label: 'Still to visit',      symbol: '○', color: '#FF5252', size: 14, fontPx: 14, weight: 700, shadow: 'rgba(0, 0, 0, 0.8)', z: -100, defaultOff: true },
];
const STRAVA_LAYER = { id: 'strava', label: 'Strava routes', symbol: '〰', color: '#FC4C02' };

// Below this zoom, Footprint and Fog hide the place markers.
const OVERLAY_MARKER_ZOOM = 5;

const COUNTRY_COLORS = { home: '#FFC107', visited: '#4CAF50', strava: '#FC4C02' };

// How much of a visited country the Countries view fills (the detail toggle).
const DETAIL_LEVELS = ['countries', 'lands', 'subregions'];

// Countries with first-level regions in data/admin1/ (built by
// scripts/build-admin1-regions.py; the first seven are also the Strava page's
// Regions section). Covers every country I've visited — add a country's file
// here after its first trip.
const ADMIN1_FILES = {
    'United States of America': 'us', 'Canada': 'canada', 'Australia': 'australia',
    'Mexico': 'mexico', 'China': 'china', 'Spain': 'spain', 'Italy': 'italy',
    'Belgium': 'belgium', 'Belize': 'belize', 'Ecuador': 'ecuador', 'France': 'france',
    'Germany': 'germany', 'Greece': 'greece', 'Haiti': 'haiti', 'Iceland': 'iceland',
    'India': 'india', 'Ireland': 'ireland', 'Jamaica': 'jamaica', 'Japan': 'japan',
    'Netherlands': 'netherlands', 'New Zealand': 'new-zealand', 'Portugal': 'portugal',
    'South Korea': 'south-korea', 'Sweden': 'sweden', 'Switzerland': 'switzerland',
    'United Kingdom': 'uk',
};

const STORAGE = { mode: 'world_map_mode', detail: 'world_map_detail', layers: 'world_map_layers_off', layersOn: 'world_map_layers_on', radius: 'world_map_radius', route: 'world_map_route_radius' };

function wmStore(key, value) {
    try {
        if (value === undefined) return localStorage.getItem(key);
        localStorage.setItem(key, value);
    } catch (e) { /* private mode / blocked storage: just don't remember */ }
    return null;
}

function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// The map's own sources: every place file, the outlines and the US states
// visited. Fetched once and shared, so the Countries table's Regions bar
// (js/world-dashboard.js) and the map don't download them twice.
let worldMapDataPromise = null;
function loadWorldMapData() {
    if (worldMapDataPromise) return worldMapDataPromise;
    worldMapDataPromise = Promise.all([
        fetch('data/worldCities.json').then(response => response.json()),
        TravelAPI.fetchMetros(),
        fetch('data/worldMountains.json').then(response => response.json()),
        fetch('data/familyTravels.json').then(response => response.json()),
        TravelAPI.fetchHighPoints(),
        TravelAPI.fetchNationalParks(),
        fetch('data/skiResorts.json').then(response => response.json()),
        fetch('data/sevenWonders.json').then(response => response.json()),
        TravelAPI.fetchPeaksWithFallback('britishIsles', 'data/british-isles-high-five.json'),
        TravelAPI.fetchPeaksWithFallback('adk46ers', 'data/adirondack46ers.json'),
        TravelAPI.fetchPeaksWithFallback('colorado14ers', 'data/colorado14ers.json'),
        TravelAPI.fetchPeaksWithFallback('countryHighpoints', 'data/country-highpoints.json'),
        fetch('data/forbes100cities.json').then(response => response.json()),
        fetch('data/world-countries.geojson').then(response => response.json()),
        loadBucketLists().catch(err => { console.warn('Bucket lists unavailable:', err); return null; }),
        // Fills Alaska / Hawaii. The worker (what the dashboards edit) is the
        // source of truth; the bundled JSON only covers it being unreachable.
        TravelAPI.fetchVisitedStates()
            .catch(() => fetch('data/visitedStates.json').then(response => response.json()))
            .catch(() => ({}))
    ])
        .then(([citiesData, metrosData, highPointsData, familyTravelsData, stateHighPointsData, nationalParksData, skiResortsData, sevenWondersData, britishIslesData, adk46ersData, colorado14ersData, countryHighpointsData, forbes100Data, countriesGeojson, bucketLists, visitedStates]) => ({
            countriesGeojson, visitedStates,
            places: collectPlaces({ citiesData, metrosData, highPointsData, familyTravelsData, stateHighPointsData, nationalParksData, skiResortsData, sevenWondersData, britishIslesData, adk46ersData, colorado14ersData, countryHighpointsData, forbes100Data }),
            todoPlaces: collectTodoPlaces(bucketLists),
        }));
    worldMapDataPromise.catch(() => { worldMapDataPromise = null; });  // let a later call retry
    return worldMapDataPromise;
}

// The highways I've driven, for the map only: the two highway files are large,
// so they are fetched apart from loadWorldMapData() and the Countries table's
// Regions bar never downloads them.
let drivenSegmentsPromise = null;
function loadDrivenSegments() {
    if (drivenSegmentsPromise) return drivenSegmentsPromise;
    drivenSegmentsPromise = Promise.all([
        fetch('data/interstateHighways.json').then(response => response.json()),
        fetch('data/highways.json').then(response => response.json()),
    ]).then(([interstateData, highwaysData]) => collectDrivenSegments(interstateData, highwaysData));
    drivenSegmentsPromise.catch(() => { drivenSegmentsPromise = null; });  // let a later call retry
    return drivenSegmentsPromise;
}

// Every Strava route as an encoded polyline (the worker's /polylines/all),
// fetched once for the map and the Regions bar.
let stravaPolylinesPromise = null;
function fetchStravaPolylines() {
    if (!stravaPolylinesPromise) {
        stravaPolylinesPromise = fetch(`${WORLD_MAP_WORKER_URL}/polylines/all`).then(res => {
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.json();
        });
        stravaPolylinesPromise.catch(() => { stravaPolylinesPromise = null; });
    }
    return stravaPolylinesPromise;
}

// Fetches the map's own data and builds it. worldData is the dashboard's
// countries data (shared, so Edit Mode toggles reach the map through refresh()).
// Resolves to createWorldMap()'s { map, refresh }.
function initWorldMap(worldData) {
    return Promise.all([loadWorldMapData(), loadDrivenSegments()])
        .then(([data, drivenSegments]) => createWorldMap('world-map', { worldData, ...data, drivenSegments }));
}

// ── Data → places / routes ────────────────────────────────────────────────────

// Every visited point, as { lat, lng, name, cat, html } where `cat` is a
// PLACE_CATEGORIES id and `html` the popup body. Duplicates within a category
// (same spot from two files) collapse into one marker.
function collectPlaces(d) {
    const places = [];
    const seen = new Set();
    function add(cat, lat, lng, name, detail, precision = 4) {
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
        const key = `${cat}:${lat.toFixed(precision)},${lng.toFixed(precision)}`;
        if (seen.has(key)) return null;
        seen.add(key);
        const place = { lat, lng, name, cat, details: detail ? [detail] : [] };
        places.push(place);
        return place;
    }
    const row = (label, value) => `<p><strong>${label}:</strong> ${escapeHtml(value)}</p>`;

    // Cities: world cities, visited US metros, my own family-travels pins.
    d.citiesData.visitedCities.forEach(c => add('cities', c.latitude, c.longitude, c.name,
        row('Country', c.country) + row('Population', c.population.toLocaleString()) + `<p>${escapeHtml(c.description)}</p>`, 3));
    d.metrosData.filter(m => m.visited).sort((a, b) => a.rank - b.rank).forEach(m => add('cities', m.coords[1], m.coords[0], m.name,
        row('Metro Area', m.metro_name) + row('Rank', `#${m.rank} in US`) + row('State', m.state) + row('Population', m.population), 3));
    const mine = d.familyTravelsData.locations.filter(l => l.visitors.includes('person1'));
    const myCityByKey = new Map();
    mine.forEach(l => {
        const p = add('cities', l.lat, l.lng, l.name, row('Country', l.country), 3);
        if (p) myCityByKey.set(`${l.lat.toFixed(2)},${l.lng.toFixed(2)}`, p);
    });
    // Forbes 100 cities I've been to are already pinned above; just tag them.
    d.forbes100Data.forEach(c => {
        const p = myCityByKey.get(`${c.coords[1].toFixed(2)},${c.coords[0].toFixed(2)}`);
        if (p) p.details.push('<p><em>Forbes 100 Most Visited Cities</em></p>');
    });

    // Country high points (the Peaks dashboard list) + other notable mountains
    // (worldMountains.json).
    d.countryHighpointsData.filter(p => p.climbed).forEach(p => add('highpoints', p.coords[1], p.coords[0], p.name,
        row('Country', p.country) + row('Elevation', `${p.elevationM.toLocaleString()} m`)));
    const elev = m => row('Elevation', `${m.elevation.toLocaleString()} ${m.elevationUnit}`);
    (d.highPointsData.otherMountains || []).forEach(m => add('mountains', m.latitude, m.longitude, m.name,
        row('Country', m.country) + elev(m) + `<p>${escapeHtml(m.description)}</p>`));

    // Peak lists.
    d.stateHighPointsData.filter(p => p.visited).forEach(p => add('mountains', p.coords[1], p.coords[0], p.name,
        row('Type', 'US State High Point') + row('Elevation', `${p.elevation.toLocaleString()} ft`)));
    d.britishIslesData.filter(p => p.climbed).forEach(p => add('mountains', p.coords[1], p.coords[0], p.name,
        row('Type', 'British Isles High Five') + row('Country', p.country) + row('Elevation', `${p.elevation.toLocaleString()} m`)));
    d.adk46ersData.filter(p => p.climbed).forEach(p => add('mountains', p.coords[1], p.coords[0], p.name,
        row('Type', 'ADK 46er') + row('Elevation', `${p.elevation.toLocaleString()} ft`)));
    d.colorado14ersData.filter(p => p.climbed).forEach(p => add('mountains', p.coords[1], p.coords[0], p.name,
        row('Type', 'Colorado 14er') + row('Elevation', `${p.elevation.toLocaleString()} ft`)));

    // Parks & landmarks. The territory parks' coords in the data sit on the
    // mainland, so pin them where they actually are.
    const parkCoordOverrides = {
        'American Samoa': { lat: -14.2710, lng: -170.1322 },
        'Virgin Islands': { lat: 18.3358, lng: -64.8963 }
    };
    d.nationalParksData.filter(np => np.visited).forEach(np => {
        const o = parkCoordOverrides[np.name];
        add('parks', o ? o.lat : np.coords[1], o ? o.lng : np.coords[0], `${np.name} National Park`, row('Type', 'US National Park'));
    });
    [['sevenWonders', 'Seven Wonders of the World'], ['sevenNaturalWonders', 'Seven Natural Wonders'],
     ['sevenNaturalWondersNominees', 'Natural Wonders Nominee']].forEach(([key, type]) => {
        (d.sevenWondersData[key] || []).filter(w => w.visited).forEach(w => add('parks', w.coordinates.lat, w.coordinates.lng, w.name,
            row('Type', type) + row('Country', w.country || w.primaryCountry || '')));
    });
    d.skiResortsData.filter(r => r.visited).forEach(r => add('parks', r.coords[1], r.coords[0], r.name, row('Type', 'Ski Resort')));

    return places;
}

// Bucket list places not visited yet, one marker per spot listing every list
// it's on.
function collectTodoPlaces(bucketLists) {
    if (!bucketLists) return [];
    const byKey = new Map();
    BUCKET_LISTS.forEach(({ id, label }) => bucketLists.lists[id].rows.forEach(r => {
        if (r.visited || !Number.isFinite(r.lat) || !Number.isFinite(r.lng)) return;
        const key = `${r.lat.toFixed(2)},${r.lng.toFixed(2)}`;
        let place = byKey.get(key);
        if (!place) {
            place = { lat: r.lat, lng: r.lng, name: r.name, cat: 'todo', details: [`<p><strong>Country:</strong> ${escapeHtml(r.country)}</p>`] };
            byKey.set(key, place);
        }
        place.details.push(`<p><em>${escapeHtml(label)}</em></p>`);
    }));
    return [...byKey.values()];
}

// Driven interstate / highway segments as [[lat, lng], …] waypoint lists.
function collectDrivenSegments(interstateData, highwaysData) {
    const segments = [];
    [[interstateData, 'interstates'], [highwaysData, 'highways']].forEach(([data, key]) => {
        ((data && data[key]) || []).forEach(road => road.routeSegments.forEach(seg => {
            if (Array.isArray(seg.drivenBy) && seg.drivenBy.includes('person1') && seg.waypoints && seg.waypoints.length >= 2) {
                segments.push(seg.waypoints);
            }
        }));
    });
    return segments;
}

// Google encoded polyline → [[lat, lng], …]
function decodeWorldPolyline(encoded) {
    const points = [];
    let index = 0, lat = 0, lng = 0;
    while (index < encoded.length) {
        let b, shift = 0, result = 0;
        do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        lat += (result & 1) ? ~(result >> 1) : (result >> 1);
        shift = 0; result = 0;
        do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        lng += (result & 1) ? ~(result >> 1) : (result >> 1);
        points.push([lat / 1e5, lng / 1e5]);
    }
    return points;
}

// Drop points closer than `step` degrees to the last kept one — plenty for a
// corridor kilometres wide, and keeps the fog redraw fast.
function thinPoints(points, step) {
    if (points.length <= 2) return points;
    const out = [points[0]];
    let [plat, plng] = points[0];
    for (let i = 1; i < points.length - 1; i++) {
        const [lat, lng] = points[i];
        if (Math.abs(lat - plat) >= step || Math.abs(lng - plng) >= step) {
            out.push(points[i]);
            plat = lat; plng = lng;
        }
    }
    out.push(points[points.length - 1]);
    return out;
}

// A route prepared for the canvas layers: copies thinned to a ladder of steps
// (coarse → fine, then the full points), its bounding box and middle latitude
// (for the corridor width). Drawing picks the coarsest copy that's still
// finer than a pixel (routes) or a fraction of the corridor (footprint).
const THIN_STEPS = [0.05, 0.015, 0.005, 0.0015, 0.0005];  // degrees; ~5.5 km … 55 m

function makeRoute(points) {
    let s = 90, n = -90, w = 180, e = -180;
    points.forEach(([lat, lng]) => {
        if (lat < s) s = lat; if (lat > n) n = lat;
        if (lng < w) w = lng; if (lng > e) e = lng;
    });
    const levels = THIN_STEPS.map(step => ({ step, pts: thinPoints(points, step) }));
    levels.push({ step: 0, pts: points });
    return { levels, s, n, w, e, midLat: (s + n) / 2 };
}

// The coarsest thinned copy of a route whose step is at most `maxStepDeg`.
function routePoints(route, maxStepDeg) {
    return route.levels.find(l => l.step <= maxStepDeg).pts;
}

// ── Point in country ──────────────────────────────────────────────────────────

function featureBBox(geometry) {
    let s = 90, n = -90, w = 180, e = -180;
    const polys = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    polys.forEach(p => p[0].forEach(([lng, lat]) => {
        if (lat < s) s = lat; if (lat > n) n = lat;
        if (lng < w) w = lng; if (lng > e) e = lng;
    }));
    return { s, n, w, e };
}

// Even-odd ray casting over every ring of a geometry at once, but only against the edges that cross the point's latitude: each
// geometry's edges are bucketed once into horizontal bands (bandIndex), so a
// test reads one band instead of every vertex of the US or Canada. Locating
// every Strava route used to spend ~10 s (phone CPU) walking whole outlines.
const bandIndexes = new WeakMap();

function bandIndex(geometry) {
    let idx = bandIndexes.get(geometry);
    if (idx) return idx;
    const polys = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    let s = 90, n = -90, vertices = 0;
    const rings = [];  // flat ring list; ringStart[p] is polygon p's first ring
    const ringStart = [];
    polys.forEach(p => {
        ringStart.push(rings.length);
        p.forEach(ring => {
            rings.push(ring);
            vertices += ring.length;
            ring.forEach(([, lat]) => { if (lat < s) s = lat; if (lat > n) n = lat; });
        });
    });
    ringStart.push(rings.length);
    // About eight edges per band; small outlines get a single band.
    const count = Math.max(1, Math.min(4096, Math.ceil(vertices / 8)));
    const height = Math.max((n - s) / count, 1e-9);
    const bands = Array.from({ length: count }, () => []);
    rings.forEach((ring, r) => {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const yi = ring[i][1], yj = ring[j][1];
            const lo = Math.max(0, Math.floor((Math.min(yi, yj) - s) / height));
            const hi = Math.min(count - 1, Math.floor((Math.max(yi, yj) - s) / height));
            for (let b = lo; b <= hi; b++) bands[b].push(r, i, j);
        }
    });
    idx = { s, n, height, count, rings, ringStart, bands, parity: new Uint8Array(rings.length) };
    bandIndexes.set(geometry, idx);
    return idx;
}

function pointInGeometry(lng, lat, geometry) {
    const idx = bandIndex(geometry);
    if (lat < idx.s || lat > idx.n) return false;
    const band = idx.bands[Math.min(idx.count - 1, Math.floor((lat - idx.s) / idx.height))];
    const { rings, ringStart, parity } = idx;
    parity.fill(0);
    for (let k = 0; k < band.length; k += 3) {
        const ring = rings[band[k]];
        const [xi, yi] = ring[band[k + 1]], [xj, yj] = ring[band[k + 2]];
        if ((yi > lat) !== (yj > lat) && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi) parity[band[k]] ^= 1;
    }
    // Inside a polygon's outer ring and none of its holes.
    for (let p = 0; p < ringStart.length - 1; p++) {
        const first = ringStart[p], end = ringStart[p + 1];
        if (!parity[first]) continue;
        let inHole = false;
        for (let r = first + 1; r < end && !inHole; r++) inHole = parity[r] === 1;
        if (!inHole) return true;
    }
    return false;
}

// A [lng, lat] inside a geometry's largest polygon (by bounding box): the
// midpoint of the first two crossings of a line through the middle of it.
function interiorPoint(geometry) {
    const polys = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
    let best = null, bestArea = -1;
    polys.forEach(rings => {
        const b = featureBBox({ type: 'Polygon', coordinates: rings });
        const area = (b.n - b.s) * (b.e - b.w);
        if (area > bestArea) { bestArea = area; best = { ring: rings[0], b }; }
    });
    if (!best) return null;
    // Nudged off the middle so the line doesn't run exactly through a vertex.
    const lat = best.b.s + (best.b.n - best.b.s) * 0.5001;
    const xs = [];
    const ring = best.ring;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i], [xj, yj] = ring[j];
        if ((yi > lat) !== (yj > lat)) xs.push((xj - xi) * (lat - yi) / (yj - yi) + xi);
    }
    if (xs.length < 2) return null;
    xs.sort((a, b) => a - b);
    return [(xs[0] + xs[1]) / 2, lat];
}

// Outlines are simplified (~1 km for regions, coarser for countries), so a pin
// on a harbour or a run along the shore can land just offshore — Galway's pin
// sits 200 m out in Galway Bay. A point no outline holds is tried again this
// far inland (degrees, ~1 km then ~2.5 km, in eight directions).
const COAST_SNAP = [0.01, 0.025].flatMap(d => [[d, 0], [-d, 0], [0, d], [0, -d], [d, d], [d, -d], [-d, d], [-d, -d]]);

// Countries smaller than this (degrees across) — the Vatican, Monaco, Nauru, …
// — are about the size of a ~1 km cell, so whichever point of a route came
// first in the cell would decide whether a route went in. Points near them are
// kept by routeCells() and tested exactly, never through the cache.
const FINE_SIZE = 0.1;

// Returns a lookup (lat, lng) → feature or null, cached on a ~1 km grid. A 1° ×
// 1° index of feature bounding boxes keeps it cheap enough for every point of
// every Strava route (the same trick as the Strava page's County Hunter).
// locate.near(lat, lng) says whether a point is in a fine feature's box.
function makeCountryLocator(features) {
    const grid = new Map();
    const fine = [];
    features.forEach(f => {
        const b = featureBBox(f.geometry);
        if (b.e - b.w < FINE_SIZE && b.n - b.s < FINE_SIZE) fine.push({ f, b });
        for (let lng = Math.floor(b.w); lng <= Math.floor(b.e); lng++) {
            for (let lat = Math.floor(b.s); lat <= Math.floor(b.n); lat++) {
                const key = `${lng},${lat}`;
                if (!grid.has(key)) grid.set(key, []);
                grid.get(key).push({ f, b });
            }
        }
    });
    const fineFeatures = new Set(fine.map(({ f }) => f));
    const inBox = (lat, lng, b) => lat >= b.s && lat <= b.n && lng >= b.w && lng <= b.e;
    function hitAt(lat, lng) {
        const cell = grid.get(`${Math.floor(lng)},${Math.floor(lat)}`);
        if (!cell) return null;
        for (const { f, b } of cell) {
            if (inBox(lat, lng, b) && pointInGeometry(lng, lat, f.geometry)) return f;
        }
        return null;
    }
    const cache = new Map();
    function locate(lat, lng) {
        for (const { f, b } of fine) {
            if (inBox(lat, lng, b) && pointInGeometry(lng, lat, f.geometry)) return f;
        }
        const key = `${lat.toFixed(2)},${lng.toFixed(2)}`;
        if (cache.has(key)) return cache.get(key);
        let hit = hitAt(lat, lng);
        for (let i = 0; !hit && i < COAST_SNAP.length; i++) hit = hitAt(lat + COAST_SNAP[i][0], lng + COAST_SNAP[i][1]);
        // Snapping into a fine feature holds for this point, not its whole cell.
        if (!fineFeatures.has(hit)) cache.set(key, hit);
        return hit;
    }
    locate.near = (lat, lng) => fine.some(({ b }) => inBox(lat, lng, b));
    return locate;
}

// The ~1 km cells a route passes through, one point each — what the country and
// region counts test, so a route counts everywhere it went, not just where it
// started (a ride from Kyoto out to Lake Biwa counts Shiga too). Near a fine
// feature (`near`, from a locator) the cells are ~10 m, so a walk into St
// Peter's Square isn't lost among the rest of Rome.
function routeCells(points, near = () => false) {
    const cells = new Map();
    points.forEach(([lat, lng]) => {
        const digits = near(lat, lng) ? 4 : 2;
        const key = `${lat.toFixed(digits)},${lng.toFixed(digits)}`;
        if (!cells.has(key)) cells.set(key, [lat, lng]);
    });
    return [...cells.values()];
}

// Runs fn over items in slices of about `sliceMs`, yielding to the browser
// between slices so a long job doesn't freeze the page. Yields with a
// MessageChannel message rather than setTimeout(0), which background tabs
// throttle to once a second or slower.
function wmYield() {
    return new Promise(resolve => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => resolve();
        ch.port2.postMessage(null);
    });
}

async function inSlices(items, fn, sliceMs = 12) {
    let start = performance.now();
    for (let i = 0; i < items.length; i++) {
        fn(items[i], i);
        if (performance.now() - start > sliceMs) {
            await wmYield();
            start = performance.now();
        }
    }
}

// The distinct features a route's cells fall in.
function featuresAlong(cells, locate) {
    const hit = new Set();
    cells.forEach(([lat, lng]) => { const f = locate(lat, lng); if (f) hit.add(f); });
    return hit;
}

// ── Regions reached, per country ──────────────────────────────────────────────
// The Countries table's Regions bar (js/world-dashboard.js): for each country
// with a data/admin1/ file, how many of its regions I've been to, by the
// Subregions view's rule (a place or a Strava route in it, or for US states
// the US dashboard marking it visited). `countries` names whose files to load.
// Also returns the ~1 km cells every route passes through (stravaCells), for
// the capitals' "check Strava" hints.
async function computeRegionProgress({ countries, countriesGeojson, visitedStates, places, encoded }) {
    const locate = makeCountryLocator(countriesGeojson.features);
    const stravaCells = [];
    // In slices, like the map's loadStrava, so the Tables view stays usable.
    await inSlices(encoded || [], enc => {
        if (!enc) return;
        const points = decodeWorldPolyline(enc);
        if (points.length) stravaCells.push(routeCells(points, locate.near));
    });
    const wanted = Object.entries(ADMIN1_FILES).filter(([name]) => countries.includes(name));
    const loaded = (await Promise.all(wanted.map(([name, file]) => fetch(`data/admin1/${file}.geojson`)
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
        .then(geojson => ({ name, geojson }))
        .catch(err => { console.warn(`Regions for ${name} unavailable:`, err); return null; })))).filter(Boolean);
    const regions = [];
    loaded.forEach(({ name, geojson }) => geojson.features.forEach(f => {
        f.properties.wmCountry = name;
        regions.push(f);
    }));
    // As on the map: other countries' outlines go in after the regions, so a
    // point in San Marino or the Vatican stops there.
    const loadedNames = new Set(loaded.map(l => l.name));
    const locateAny = makeCountryLocator(regions.concat(countriesGeojson.features.filter(f => !loadedNames.has(f.properties.name))));
    const locateRegion = (lat, lng) => { const f = locateAny(lat, lng); return f && f.properties.wmCountry ? f : null; };
    const been = new Set();
    places.forEach(p => { const f = locateRegion(p.lat, p.lng); if (f) been.add(f); });
    await inSlices(stravaCells, cells => featuresAlong(cells, locateRegion).forEach(f => been.add(f)));
    const byCountry = {};
    regions.forEach(f => {
        const { wmCountry, aliases, name } = f.properties;
        const c = byCountry[wmCountry] || (byCountry[wmCountry] = { done: 0, total: 0, visited: [], missing: [] });
        c.total++;
        const reached = been.has(f) || (wmCountry === HOME_COUNTRY && (aliases || [name]).some(a => visitedStates[a] === true));
        if (reached) c.done++;
        (reached ? c.visited : c.missing).push(name);
    });
    return { byCountry, stravaCells };
}

// ── Footprint / fog canvas layer ──────────────────────────────────────────────
//
// Draws a mask of everything within `pointKm` of a place and `routeKm` of a
// route, then either washes it green ('footprint') or punches it out of a dark
// fog ('fog'). The mask is drawn at half resolution and scaled up, which
// softens its edges for free (plus a real blur where canvas filters exist).
// The canvas covers the view plus half a screen on every side so a drag
// doesn't expose its edge before the redraw at moveend.

const MASK_SCALE = 0.5;
// At world zoom 100 km is ~3 px, so every shape gets a floor (in screen px)
// to keep a lone city or a short route visible on the overview.
const MIN_POINT_PX = 5;
const MIN_ROUTE_PX = 3;
const EARTH_CIRCUMFERENCE_M = 40075016.686;

// The smoke texture: SVG feTurbulence (what the old SVG fog filtered with),
// rendered once into a tileable 512px image. Loads asynchronously; until then
// the fog is drawn flat, and `onReady` asks for a redraw.
let fogTexture = null;
let fogTextureLoading = false;
function getFogTexture(onReady) {
    if (fogTexture || fogTextureLoading) return fogTexture;
    fogTextureLoading = true;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512">
        <filter id="f" x="0" y="0" width="100%" height="100%">
            <feTurbulence type="fractalNoise" baseFrequency="0.0117" numOctaves="5" seed="3" stitchTiles="stitch"/>
            <feColorMatrix type="matrix" values="0 0 0 0 0.58  0 0 0 0 0.6  0 0 0 0 0.65  2.4 0 0 0 -1.05"/>
        </filter>
        <rect width="512" height="512" filter="url(#f)"/>
    </svg>`;
    const img = new Image();
    img.onload = () => { fogTexture = img; if (onReady) onReady(); };
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    return null;
}

// A canvas the size of the view plus half a screen on every side (so a drag
// doesn't expose its edge before the redraw at moveend), redrawn on every
// move/zoom and scaled during Leaflet's zoom animation. Subclasses implement
// _draw(frame); frame.project(scale) gives fast lat/lng → canvas-pixel
// functions (Spherical Mercator by hand, as L.CRS.EPSG3857 does — much faster
// than latLngToLayerPoint for hundreds of thousands of route points).
const CanvasOverlay = L.Layer.extend({
    // pad: how far past the view the canvas reaches, in screens on each side.
    options: { className: '', hiDPI: false, pad: 0.5 },

    onAdd(map) {
        this._canvas = L.DomUtil.create('canvas', 'wm-canvas-overlay ' + this.options.className, this.getPane());
        if (map._zoomAnimated) L.DomUtil.addClass(this._canvas, 'leaflet-zoom-animated');
        this.redraw();
    },

    onRemove() {
        L.Util.cancelAnimFrame(this._frame);
        this._frame = null;
        L.DomUtil.remove(this._canvas);
        this._canvas = null;
    },

    getEvents() {
        // `zoom` fires on every frame of a pinch (touch, or a Safari trackpad
        // pinch), which moves the map without a zoom animation; follow it
        // the way Leaflet's own renderers do.
        const events = { moveend: this._redrawSoon, viewreset: this.redraw, resize: this.redraw, zoom: this._onZoom };
        if (this._map && this._map._zoomAnimated) events.zoomanim = this._animateZoom;
        return events;
    },

    _onZoom() {
        this._animateZoom({ zoom: this._map.getZoom(), center: this._map.getCenter() });
    },

    // While the wheel is still spinning, the next zoom step starts in the
    // frame after this one lands; skip the redraw then (the zoom animation
    // just scales the current canvas) and draw once the map comes to rest.
    _redrawSoon() {
        if (this._frame) return;
        this._frame = L.Util.requestAnimFrame(() => {
            this._frame = null;
            if (this._map && !this._map._animatingZoom) this.redraw();
        });
    },

    setOptions(options) {
        L.setOptions(this, options);
        return this.redraw();
    },

    _animateZoom(e) {
        if (!this._topLeftLatLng) return;
        const scale = this._map.getZoomScale(e.zoom, this._zoom);
        const offset = this._map._latLngToNewLayerPoint(this._topLeftLatLng, e.zoom, e.center);
        L.DomUtil.setTransform(this._canvas, offset, scale);
    },

    redraw() {
        const map = this._map;
        if (!map || !this._canvas) return this;
        const size = map.getSize();
        const pad = Math.round(Math.max(size.x, size.y) * (this._padNow ?? this.options.pad));
        this._pad = pad;
        const w = size.x + pad * 2, h = size.y + pad * 2;
        const topLeft = map.containerPointToLayerPoint([-pad, -pad]);
        const zoom = map.getZoom();
        this._topLeftLatLng = map.layerPointToLatLng(topLeft);
        this._topLeft = topLeft;
        this._zoom = zoom;

        const dpr = this.options.hiDPI ? Math.min(2, window.devicePixelRatio || 1) : 1;
        const canvas = this._canvas;
        // Resizing a canvas reallocates it; skip that when the size holds
        // (every _draw clears what it draws on).
        const cw = Math.round(w * dpr), ch = Math.round(h * dpr);
        if (canvas.width !== cw || canvas.height !== ch) {
            canvas.width = cw; canvas.height = ch;
            canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
        }
        L.DomUtil.setPosition(canvas, topLeft);

        const worldPx = 256 * Math.pow(2, zoom);
        const origin = map.getPixelOrigin();
        const ox = topLeft.x + origin.x, oy = topLeft.y + origin.y;
        const project = scale => ({
            px: lng => ((lng + 180) / 360 * worldPx - ox) * scale,
            py: lat => {
                const c = Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI / 180;
                return ((1 - Math.log(Math.tan(c) + 1 / Math.cos(c)) / Math.PI) / 2 * worldPx - oy) * scale;
            },
        });
        this._draw({
            canvas, w, h, dpr, zoom, worldPx, ox, oy, project,
            view: L.latLngBounds(this._topLeftLatLng, map.layerPointToLatLng(topLeft.add([w, h]))),
            // km → CSS pixels at a latitude.
            kmToPx: (km, lat) => km * 1000 / (EARTH_CIRCUMFERENCE_M * Math.cos(lat * Math.PI / 180) / worldPx),
        });
        return this;
    },
});

// Is a route (makeRoute()) at least partly inside `view`, padded by `marginDeg`?
function routeInView(r, view, marginDeg = 0) {
    return !(r.n < view.getSouth() - marginDeg || r.s > view.getNorth() + marginDeg ||
             r.e < view.getWest() - marginDeg || r.w > view.getEast() + marginDeg);
}

const FootprintLayer = CanvasOverlay.extend({
    options: { pane: 'footprintPane', className: 'wm-footprint-canvas', mode: 'footprint', pointKm: 100, routeKm: 50 },

    // getSources() → { points: [{lat, lng}], routes: [makeRoute()] }
    initialize(getSources, options) {
        this._getSources = getSources;
        L.setOptions(this, options);
        this._mask = document.createElement('canvas');
        this._blurred = document.createElement('canvas');
    },

    // The blurred mask recoloured to `color` (alpha where the mask is solid).
    _tinted(mask, color) {
        const t = this._tint || (this._tint = document.createElement('canvas'));
        t.width = mask.width; t.height = mask.height;
        const c = t.getContext('2d');
        c.drawImage(mask, 0, 0);
        c.globalCompositeOperation = 'source-in';
        c.fillStyle = color;
        c.fillRect(0, 0, t.width, t.height);
        return t;
    },

    _draw({ canvas, w, h, worldPx, ox, oy, project, view, kmToPx }) {
        const s = MASK_SCALE;
        const { px, py } = project(s);
        const mw = Math.ceil(w * s), mh = Math.ceil(h * s);
        const mask = this._mask;
        mask.width = mw; mask.height = mh;
        const m = mask.getContext('2d');
        m.fillStyle = m.strokeStyle = '#000';
        m.lineCap = m.lineJoin = 'round';

        const { points, routes } = this._getSources();
        let maxR = 0;
        m.beginPath();
        points.forEach(({ lat, lng }) => {
            const r = Math.max(MIN_POINT_PX, kmToPx(this.options.pointKm, lat)) * s;
            const x = px(lng), y = py(lat);
            if (x < -r || y < -r || x > mw + r || y > mh + r) return;
            if (r > maxR) maxR = r;
            m.moveTo(x + r, y);
            m.arc(x, y, r, 0, Math.PI * 2);
        });
        m.fill();

        // Routes: cull by bounding box against the canvas extent (plus the
        // corridor), then stroke a copy thinned to a third of the corridor
        // (or a pixel, if finer) with a corridor-wide pen. Routes whose pens
        // round to the same width share one path and one stroke.
        const pxDeg = 360 / worldPx;
        const maxStep = Math.max(this.options.routeKm / 3 / 111, pxDeg);
        const paths = new Map();  // rounded mask-px width → Path2D
        routes.forEach(r => {
            const width = Math.round(Math.max(MIN_ROUTE_PX, kmToPx(this.options.routeKm, r.midLat) * 2) * s);
            const marginDeg = this.options.routeKm / 111 / Math.max(0.1, Math.cos(r.midLat * Math.PI / 180));
            if (!routeInView(r, view, marginDeg)) return;
            const pts = routePoints(r, maxStep);
            let path = paths.get(width);
            if (!path) paths.set(width, path = new Path2D());
            path.moveTo(px(pts[0][1]), py(pts[0][0]));
            for (let i = 1; i < pts.length; i++) path.lineTo(px(pts[i][1]), py(pts[i][0]));
            if (pts.length === 1) path.lineTo(px(pts[0][1]) + 0.01, py(pts[0][0]));
            if (width / 2 > maxR) maxR = width / 2;
        });
        paths.forEach((path, width) => { m.lineWidth = Math.max(1, width); m.stroke(path); });

        // Soften the mask edge in proportion to its size (blur ≈ 8% of the
        // largest radius at full resolution, as the old SVG fog did).
        const blurred = this._blurred;
        blurred.width = mw; blurred.height = mh;
        const b = blurred.getContext('2d');
        if ('filter' in b) b.filter = `blur(${Math.max(0.5, Math.min(maxR * 0.08, 5))}px)`;
        b.drawImage(mask, 0, 0);

        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.clearRect(0, 0, w, h);
        if (this.options.mode === 'fog') {
            ctx.fillStyle = 'rgba(15, 15, 18, 0.92)';
            ctx.fillRect(0, 0, w, h);
            // Anchor the smoke texture to the world, not the canvas, so it
            // doesn't jump on every redraw.
            const texture = getFogTexture(() => this.redraw());
            if (texture) {
                ctx.save();
                ctx.globalAlpha = 0.1;
                ctx.translate(-(ox % 512), -(oy % 512));
                ctx.fillStyle = ctx.createPattern(texture, 'repeat');
                ctx.fillRect(ox % 512, oy % 512, w, h);
                ctx.restore();
            }
            ctx.globalCompositeOperation = 'destination-out';
            ctx.drawImage(blurred, 0, 0, w, h);
            // On the dark basemap the cleared ground is nearly as dark as the
            // fog, so lift it with a faint wash to make the explored areas read.
            ctx.globalCompositeOperation = 'source-over';
            ctx.drawImage(this._tinted(blurred, 'rgba(190, 230, 190, 0.16)'), 0, 0, w, h);
        } else {
            ctx.drawImage(blurred, 0, 0, w, h);
            ctx.globalCompositeOperation = 'source-in';
            ctx.fillStyle = 'rgba(102, 187, 106, 0.5)';
            ctx.fillRect(0, 0, w, h);
        }
        ctx.globalCompositeOperation = 'source-over';
    },
});

// Every Strava route on one canvas. One L.polyline per route meant Leaflet
// re-projected, clipped and simplified every point of every route after each
// zoom — over a second per zoom step with a few thousand routes. Here routes
// outside the view are skipped and each zoom draws copies thinned to about a
// pixel, all in a single stroke. The routes aren't interactive, so nothing is
// lost by not being Leaflet paths.
const RoutesLayer = CanvasOverlay.extend({
    options: { className: 'wm-routes-canvas', hiDPI: true, color: '#FC4C02', weight: 1.4, opacity: 0.75 },

    // getRoutes() → [makeRoute()]
    initialize(getRoutes, options) {
        this._getRoutes = getRoutes;
        L.setOptions(this, options);
    },

    _draw({ canvas, dpr, worldPx, project, view }) {
        const { px, py } = project(dpr);
        const maxStep = 1.2 * 360 / worldPx;  // about a pixel
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.strokeStyle = this.options.color;
        ctx.globalAlpha = this.options.opacity;
        ctx.lineWidth = this.options.weight * dpr;
        ctx.lineCap = ctx.lineJoin = 'round';
        ctx.beginPath();
        this._getRoutes().forEach(r => {
            if (!routeInView(r, view)) return;
            const pts = routePoints(r, maxStep);
            ctx.moveTo(px(pts[0][1]), py(pts[0][0]));
            for (let i = 1; i < pts.length; i++) ctx.lineTo(px(pts[i][1]), py(pts[i][0]));
        });
        ctx.stroke();
    },
});

// Every place marker on one canvas. As Leaflet DOM markers (~640 of them),
// each frame of a wheel / pinch zoom moved every marker element, which was
// most of the map's zoom lag on phones. Here a zoom frame is one cleared
// canvas and a stamp per marker in view. Markers keep their glyphs, colours
// and stacking (categories drawn in `z` order); clicks are hit-tested by hand
// (see createWorldMap), since a canvas over the map would otherwise swallow
// the clicks meant for the countries underneath.
const PlacesLayer = CanvasOverlay.extend({
    // Redrawn while the map moves (below), so it needs only a small margin
    // past the view: a near screen-sized canvas is far cheaper to clear and
    // composite on every zoom frame than the other canvases' half screen.
    options: { pane: 'markerPane', className: 'wm-places-canvas', hiDPI: true, pad: 0.2 },

    // places: [{ lat, lng, cat }]; categories: PLACE_CATEGORIES
    initialize(places, categories, options) {
        L.setOptions(this, options);
        this._cats = categories.slice().sort((a, b) => a.z - b.z);
        this._byCat = Object.fromEntries(categories.map(c => [c.id, []]));
        places.forEach(p => this._byCat[p.cat] && this._byCat[p.cat].push(p));
        this._shown = new Set();
        this._sprites = {};
    },

    showCategory(id, on) {
        this._shown[on ? 'add' : 'delete'](id);
        return this.redraw();
    },

    // Redraw on every zoom frame (cheap: a stamp per marker in view), so
    // markers keep their size while the map zooms, as DOM markers did,
    // instead of scaling with the canvas; while dragging, only once the drag
    // has used up half the margin.
    getEvents() {
        const events = CanvasOverlay.prototype.getEvents.call(this);
        delete events.zoom;
        events.move = this._redrawOnMove;
        return events;
    },

    _redrawOnMove() {
        const map = this._map;
        if (map._animatingZoom || !this._topLeft) return;
        if (map.getZoom() !== this._zoom) {
            // Mid-zoom frames draw just the view (moveend restores the margin).
            this._padNow = 0;
            this.redraw();
            this._padNow = null;
            return;
        }
        const pad = this._pad;
        // In layer points: a lat/lng corner can lie past the world's edge
        // (zoomed out), where it clamps and would look like a move.
        const at = map.layerPointToContainerPoint(this._topLeft);
        if (Math.abs(at.x + pad) > pad / 2 || Math.abs(at.y + pad) > pad / 2) this.redraw();
    },

    // A category's glyph, rendered once (with its text shadow) for stamping.
    _sprite(cat, dpr, font) {
        const key = `${cat.id}@${dpr}`;
        if (this._sprites[key]) return this._sprites[key];
        const pad = 3, size = cat.size + pad * 2;
        const c = document.createElement('canvas');
        c.width = c.height = Math.ceil(size * dpr);
        const ctx = c.getContext('2d');
        ctx.scale(dpr, dpr);
        ctx.font = `${cat.weight || 'normal'} ${cat.fontPx}px ${font}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = cat.color;
        ctx.shadowColor = cat.shadow || 'rgba(0, 0, 0, 0.3)';
        ctx.shadowBlur = 2 * dpr;  // shadowBlur ignores the transform
        ctx.shadowOffsetX = ctx.shadowOffsetY = cat.shadow ? 0 : dpr;
        ctx.fillText(cat.symbol, size / 2, size / 2 + 0.5);
        return (this._sprites[key] = { canvas: c, size });
    },

    _draw({ canvas, dpr, project, view }) {
        const { px, py } = project(1);
        const ctx = canvas.getContext('2d');
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        // Read once: getComputedStyle on every frame forces a style recalc.
        const font = this._font || (this._font = getComputedStyle(this._map.getContainer()).fontFamily || 'sans-serif');
        const s = view.getSouth(), n = view.getNorth(), w = view.getWest(), e = view.getEast();
        this._cats.forEach(cat => {
            if (!this._shown.has(cat.id)) return;
            const { canvas: img, size } = this._sprite(cat, dpr, font);
            this._byCat[cat.id].forEach(({ lat, lng }) => {
                if (lat < s || lat > n || lng < w || lng > e) return;
                ctx.drawImage(img, px(lng) - size / 2, py(lat) - size / 2, size, size);
            });
        });
    },

    // The topmost shown place within reach of a container point, or null.
    placeAt(point) {
        const map = this._map;
        if (!map) return null;
        let best = null, bestD = Infinity;
        this._cats.forEach(cat => {
            if (!this._shown.has(cat.id)) return;
            const reach = cat.size / 2 + 4;
            this._byCat[cat.id].forEach(p => {
                const q = map.latLngToContainerPoint([p.lat, p.lng]);
                const d = Math.hypot(q.x - point.x, q.y - point.y);
                // Later (higher) categories win ties, as they're drawn on top.
                if (d <= reach && d <= bestD) { best = p; bestD = d; }
            });
        });
        return best;
    },
});

// One of the place categories as a layer of its own, for the layer control and
// the chips (map.hasLayer, layeradd / layerremove); its markers are drawn by
// the shared PlacesLayer.
const PlaceCategoryLayer = L.Layer.extend({
    initialize(places, id) { this._places = places; this._id = id; },
    onAdd() { this._places.showCategory(this._id, true); },
    onRemove() { this._places.showCategory(this._id, false); },
});

// ── The map ───────────────────────────────────────────────────────────────────

function createWorldMap(mapId, { worldData, countriesGeojson, visitedStates, places, todoPlaces = [], drivenSegments }) {
    const container = document.getElementById(mapId);
    // The furthest out the map may zoom: where the world (256·2^z px tall)
    // still fills the map's height, so there's never grey above the Arctic or
    // below Antarctica — on a tall phone map that's past zoom 1.
    const fillZoom = () => Math.max(1, Math.ceil(Math.log2(map.getSize().y / 256) * 10) / 10);
    const narrow = container && container.clientWidth < 600;
    const map = L.map(mapId, {
        center: narrow ? [30, -40] : [25, 10],  // phones: the US and Europe
        zoom: narrow ? 1 : 2,
        minZoom: 1,
        maxBounds: [[-85.06, -540], [85.06, 540]],  // vertical clamp only; worldCopyJump wraps sideways
        maxBoundsViscosity: 1,
        zoomSnap: 0.1,
        zoomDelta: 1,  // +/− buttons, double-click / double-tap, keyboard: one level, as on other maps
        worldCopyJump: true,
        gestureHandling: true,
        tap: false,  // avoid Leaflet's synthetic-click delay, which breaks the fullscreen gesture on mobile
        fullscreenControl: true,
        fullscreenControlOptions: { position: 'topleft' },
    });

    // Gesture handling (two-finger / ctrl-scroll) only makes sense inline.
    map.on('enterFullscreen', () => map.gestureHandling.disable());
    map.on('exitFullscreen',  () => map.gestureHandling.enable());
    map.setMinZoom(fillZoom());
    if (map.getZoom() < map.getMinZoom()) map.setZoom(map.getMinZoom(), { animate: false });
    map.on('resize', () => map.setMinZoom(fillZoom()));  // fullscreen / rotation

    map.createPane('footprintPane').style.zIndex = 350;  // over the basemap, under routes and markers
    map.getPane('footprintPane').style.pointerEvents = 'none';
    map.createPane('regionPane').style.zIndex = 399;     // just under the country outlines and routes

    const state = {
        mode: ['countries', 'footprint', 'fog'].includes(wmStore(STORAGE.mode)) ? wmStore(STORAGE.mode) : 'countries',
        isDark: true,
        detail: DETAIL_LEVELS.includes(wmStore(STORAGE.detail)) ? wmStore(STORAGE.detail) : 'lands',
        stravaRoutes: [],           // makeRoute() per Strava activity, once loaded
        stravaCells: [],            // routeCells() per Strava activity
        stravaByPart: new Map(),    // outline feature → Strava activities through it
    };

    // ── Layers ──
    const placesLayer = new PlacesLayer(places.concat(todoPlaces), PLACE_CATEGORIES).addTo(map);
    const placeGroups = {};
    PLACE_CATEGORIES.forEach(cat => { placeGroups[cat.id] = new PlaceCategoryLayer(placesLayer, cat.id); });
    // Light basemaps get a heavier, more opaque line so the routes stay punchy.
    const stravaStyle = () => ({ weight: state.isDark ? 1.4 : 2, opacity: state.isDark ? 0.75 : 0.9 });
    const stravaLayer = new RoutesLayer(() => state.stravaRoutes, { color: STRAVA_LAYER.color, ...stravaStyle() });
    const overlayLabel = c => `<span class="wm-layer-symbol" style="color:${c.color}">${c.symbol}</span> ${c.label}`;
    const overlays = {};
    PLACE_CATEGORIES.forEach(cat => { overlays[overlayLabel(cat)] = placeGroups[cat.id]; });
    overlays[overlayLabel(STRAVA_LAYER)] = stravaLayer;

    setupMapBasemaps(map, {
        overlays,
        defaultBasemap: 'dark',
        onThemeChange: isDark => { state.isDark = isDark; restyleCountries(); restyleStrava(); },
    });
    new MapLocationControl().addTo(map);

    // ── Countries ──
    // An outline is a country's core or one of its outlying parts (the Azores,
    // the Canaries, Hawaii, …; `part` names it). The detail toggle picks how
    // much of a visited country fills:
    //   countries   all of it, overseas parts included
    //   lands       its core, plus each outlying part I've been to
    //   subregions  each first-level region (state, province) I've been to, for
    //               the countries in ADMIN1_FILES; lands everywhere else
    // "Been to" is a place or a Strava route start inside it, or for Alaska /
    // Hawaii (and US states) the US dashboard marking the state visited.
    const locate = makeCountryLocator(countriesGeojson.features);
    const placesByPart = new Map();
    places.forEach(p => {
        const f = locate(p.lat, p.lng);
        if (f) placesByPart.set(f, (placesByPart.get(f) || 0) + 1);
    });
    const partsByCountry = new Map();
    countriesGeojson.features.forEach(f => {
        const name = f.properties.name;
        if (!partsByCountry.has(name)) partsByCountry.set(name, []);
        partsByCountry.get(name).push(f);
    });
    const listed = new Map();
    const indexCountries = data => {
        listed.clear();
        CONTINENT_KEYS.forEach(k => data[k].forEach(c => listed.set(c.name, c)));
    };
    indexCountries(worldData);

    // Subregions (filled in by loadRegions below).
    const regionData = new Map();   // country name → its region features, once loaded
    let locateRegion = () => null;  // one index over every loaded country's regions
    const regionCovered = new Set();  // outline features the loaded regions cover
    const regionLoads = new Set();  // country names fetched or being fetched
    const placesByRegion = new Map();
    const pinNamesByRegion = new Map();  // region feature → names of the pins in it
    const stravaByRegion = new Map();

    const isVisitedCountry = name => name === HOME_COUNTRY || !!(listed.get(name) || {}).visited;
    const visitedColor = name => name === HOME_COUNTRY ? 'home' : 'visited';
    const lineColor = () => state.isDark ? 'rgba(255, 255, 255, 0.28)' : 'rgba(40, 40, 40, 0.35)';

    function beenToPart(f) {
        return placesByPart.get(f) || state.stravaByPart.get(f)
            || (f.properties.name === HOME_COUNTRY && visitedStates[f.properties.part] === true);
    }

    function countryStatus(feature) {
        const { name, part } = feature.properties;
        const scope = state.detail === 'countries' ? partsByCountry.get(name) : [feature];
        const been = scope.some(beenToPart);
        if (isVisitedCountry(name)) {
            // Outside the whole-country view, an outlying part fills only once
            // I've been to it.
            if (part && !been && state.detail !== 'countries') return 'none';
            return visitedColor(name);
        }
        // Territories aren't in countries.json: they count once I've a place
        // or a route inside them.
        if (!listed.has(name) && been) return 'visited';
        if (scope.some(f => state.stravaByPart.get(f))) return 'strava';
        return 'none';
    }

    // Subregions view: an outline whose regions are drawn keeps only its border.
    // Parts no region covers (Tokelau, the Dutch Caribbean) keep the lands fill.
    const regionsShown = f => state.detail === 'subregions' && regionCovered.has(f);

    function fillStyle(status) {
        if (status === 'none') {
            return { color: lineColor(), weight: 0.6, opacity: 1, fill: true, fillColor: state.isDark ? '#fff' : '#000', fillOpacity: 0.03 };
        }
        const color = COUNTRY_COLORS[status];
        return { color, weight: 1, opacity: 0.9, fill: true, fillColor: color, fillOpacity: status === 'strava' ? 0.3 : 0.5 };
    }

    function countryStyle(feature) {
        if (regionsShown(feature)) {
            // No fill, so clicks reach the regions underneath.
            return { color: state.isDark ? 'rgba(255, 255, 255, 0.55)' : 'rgba(40, 40, 40, 0.6)', weight: 1, opacity: 1, fill: false };
        }
        return fillStyle(countryStatus(feature));
    }

    function flagEmoji(iso) {
        if (!/^[A-Z]{2}$/.test(iso || '')) return '';
        return String.fromCodePoint(...[...iso].map(c => 0x1F1E6 + c.charCodeAt(0) - 65));
    }

    function countryPopup(feature) {
        const { name, iso, sov, part } = feature.properties;
        const entry = listed.get(name);
        const status = countryStatus(feature);
        const placeCount = placesByPart.get(feature) || 0;
        const stravaCount = state.stravaByPart.get(feature) || 0;
        const statusText = {
            home: 'Home', visited: 'Visited', none: 'Not yet visited',
            strava: 'Strava activity, not marked visited',
        }[status];
        const lines = [];
        if (part) lines.push(`Part of ${escapeHtml(name)}`);
        else if (!entry) lines.push(sov && sov !== name ? `Territory of ${escapeHtml(sov)}` : 'Not counted as a country');
        if (entry && entry.population && !part) lines.push(`Population ${entry.population.toLocaleString()}`);
        if (placeCount) lines.push(`${placeCount.toLocaleString()} place${placeCount === 1 ? '' : 's'} on the map`);
        if (stravaCount) lines.push(`${stravaCount.toLocaleString()} Strava ${stravaCount === 1 ? 'activity' : 'activities'}`);
        return `
            <div class="wm-popup">
                <h3>${flagEmoji(iso)} ${escapeHtml(part || name)}</h3>
                <div class="wm-popup-status wm-status-${status}">${statusText}</div>
                ${lines.map(l => `<p>${l}</p>`).join('')}
                ${entry ? '<p><a href="#tables">See all countries →</a></p>' : ''}
            </div>`;
    }

    const countryLayer = L.geoJSON(countriesGeojson, {
        // Leaflet's default 10% renderer padding makes polygons vanish at the
        // leading edge while dragging; half a screen keeps them drawn.
        renderer: L.svg({ padding: 0.5 }),
        style: countryStyle,
        onEachFeature(feature, layer) {
            layer.bindPopup(() => countryPopup(feature), { maxWidth: 260 });
            layer.on('mouseover', () => layer.setStyle({ weight: 2, fillOpacity: Math.min(0.75, (countryStyle(feature).fillOpacity || 0) + 0.15) }));
            layer.on('mouseout', () => countryLayer.resetStyle(layer));
        },
    });

    function restyleCountries() {
        countryLayer.setStyle(countryStyle);
        regionLayer.setStyle(regionStyle);
    }

    // ── Subregions ──
    // Boundaries are fetched per country, the first time the Subregions view
    // needs them, and only for countries I've been to.

    function beenToRegion(f) {
        const { wmCountry, aliases } = f.properties;
        return placesByRegion.get(f) || stravaByRegion.get(f)
            || (wmCountry === HOME_COUNTRY && (aliases || [f.properties.name]).some(a => visitedStates[a] === true));
    }

    function regionStatus(f) {
        const country = f.properties.wmCountry;
        if (isVisitedCountry(country)) return beenToRegion(f) ? visitedColor(country) : 'none';
        return stravaByRegion.get(f) ? 'strava' : 'none';
    }

    function regionStyle(f) {
        const style = fillStyle(regionStatus(f));
        // Region borders are the fine ones; the country border sits on top.
        return regionStatus(f) === 'none' ? { ...style, weight: 0.4 } : { ...style, color: lineColor(), weight: 0.6 };
    }

    function regionPopup(f) {
        const { name, wmCountry, aliases } = f.properties;
        const status = regionStatus(f);
        const placeCount = placesByRegion.get(f) || 0;
        const stravaCount = stravaByRegion.get(f) || 0;
        const lines = [`Part of ${escapeHtml(wmCountry)}`];
        if (placeCount) lines.push(`${placeCount.toLocaleString()} place${placeCount === 1 ? '' : 's'} on the map`);
        if (stravaCount) lines.push(`${stravaCount.toLocaleString()} Strava ${stravaCount === 1 ? 'activity' : 'activities'}`);
        if (wmCountry === HOME_COUNTRY && (aliases || [name]).some(a => visitedStates[a] === true)) lines.push('Marked visited on the US dashboard');
        const statusText = { home: 'Visited', visited: 'Visited', none: 'Not yet visited', strava: 'Strava activity, country not marked visited' }[status];
        return `
            <div class="wm-popup">
                <h3>${escapeHtml(name)}</h3>
                <div class="wm-popup-status wm-status-${status}">${statusText}</div>
                ${lines.map(l => `<p>${l}</p>`).join('')}
            </div>`;
    }

    const regionLayer = L.geoJSON(null, {
        pane: 'regionPane',
        renderer: L.svg({ padding: 0.5, pane: 'regionPane' }),
        style: regionStyle,
        onEachFeature(feature, layer) {
            layer.bindPopup(() => regionPopup(feature), { maxWidth: 260 });
            layer.on('mouseover', () => layer.setStyle({ weight: 2, fillOpacity: Math.min(0.75, (regionStyle(feature).fillOpacity || 0) + 0.15) }));
            layer.on('mouseout', () => regionLayer.resetStyle(layer));
        },
    });

    function countRegions() {
        placesByRegion.clear();
        stravaByRegion.clear();
        pinNamesByRegion.clear();
        const bump = (m, f) => m.set(f, (m.get(f) || 0) + 1);
        places.forEach(p => {
            const f = locateRegion(p.lat, p.lng);
            if (!f) return;
            bump(placesByRegion, f);
            if (!pinNamesByRegion.has(f)) pinNamesByRegion.set(f, []);
            pinNamesByRegion.get(f).push(p.name);
        });
        state.stravaCells.forEach(cells => featuresAlong(cells, locateRegion).forEach(f => bump(stravaByRegion, f)));
        renderComparison();
    }

    // Fetches every wanted country's regions together, then indexes and counts
    // once, rather than re-scanning every route as each file lands.
    function loadRegions() {
        const wanted = Object.entries(ADMIN1_FILES).filter(([name]) => {
            if (regionLoads.has(name)) return false;
            return isVisitedCountry(name) || (partsByCountry.get(name) || []).some(f => beenToPart(f));
        });
        if (!wanted.length) return;
        wanted.forEach(([name]) => regionLoads.add(name));
        Promise.all(wanted.map(([name, file]) => fetch(`data/admin1/${file}.geojson`)
            .then(response => { if (!response.ok) throw new Error(`HTTP ${response.status}`); return response.json(); })
            .then(geojson => ({ name, geojson }))
            .catch(err => {
                // Without its regions the country just keeps its lands view.
                console.warn(`Regions for ${name} unavailable:`, err);
                regionLoads.delete(name);
                return null;
            })))
            .then(loaded => {
                loaded = loaded.filter(Boolean);
                if (!loaded.length) return;
                loaded.forEach(({ name, geojson }) => {
                    geojson.features.forEach(f => { f.properties.wmCountry = name; });
                    regionData.set(name, geojson.features);
                    regionLayer.addData(geojson);
                });
                // Every other country's outline goes in after the regions, so a
                // point in San Marino, the Vatican or Monaco (no Italian or
                // French region holds it) stops there instead of snapping ~1 km
                // into the region next door. Regions are tested first, so a
                // point a region holds still counts where the coarser country
                // outlines disagree.
                const others = countriesGeojson.features.filter(f => !regionData.has(f.properties.name));
                const locateAny = makeCountryLocator([...regionData.values()].flat().concat(others));
                locateRegion = (lat, lng) => {
                    const f = locateAny(lat, lng);
                    return f && f.properties.wmCountry ? f : null;
                };
                loaded.forEach(({ name }) => (partsByCountry.get(name) || []).forEach(f => {
                    const pt = interiorPoint(f.geometry);
                    const hit = pt && locateRegion(pt[1], pt[0]);
                    if (hit && hit.properties.wmCountry === name) regionCovered.add(f);
                }));
                countRegions();
                restyleCountries();
                renderLegend();
            });
    }

    function updateRegionLayer() {
        if (state.mode === 'countries' && state.detail === 'subregions') {
            loadRegions();
            regionLayer.addTo(map);
        } else {
            map.removeLayer(regionLayer);
        }
    }

    // ── Place markers ──
    // Drawn by placesLayer; its canvas lets pointer events through, and a
    // click (or tap) near a marker is caught here, before it reaches the
    // country underneath, and opens the marker's popup.
    const catById = Object.fromEntries(PLACE_CATEGORIES.map(c => [c.id, c]));
    const placeCounts = {};
    places.concat(todoPlaces).forEach(p => { placeCounts[p.cat] = (placeCounts[p.cat] || 0) + 1; });
    const placePopup = p => `<div class="${p.cat === 'cities' || p.cat === 'parks' ? 'city-popup' : 'high-point-popup'}"><h3>${escapeHtml(p.name)}</h3>${p.details.join('')}</div>`;
    const mapEl = map.getContainer();
    const placeUnder = e => {
        // Not over popups or controls, not after a drag, and not while the
        // footprint overview hides the markers. Over open water the target is
        // the map container itself (Leaflet's tiles ignore the pointer), so
        // rule out controls / popups rather than requiring the map pane —
        // otherwise markers on small islands couldn't be clicked.
        if (!mapEl.contains(e.target) || e.target.closest('.leaflet-control-container, .leaflet-popup-pane')) return null;
        if (map.dragging && map.dragging.moved()) return null;
        if (mapEl.classList.contains('wm-hide-markers')) return null;
        return placesLayer.placeAt(map.mouseEventToContainerPoint(e));
    };
    mapEl.addEventListener('click', e => {
        const p = placeUnder(e);
        if (!p) return;
        e.stopPropagation();
        L.popup({ offset: [0, 7 - catById[p.cat].size / 2] })
            .setLatLng([p.lat, p.lng]).setContent(placePopup(p)).openOn(map);
    }, true);
    // Hover: a pointer cursor and the place's name, as the DOM markers had.
    // Skipped while a button is down (a drag), and the DOM is only touched
    // when the place under the pointer changes.
    let hoverFrame = null, hovered = null;
    mapEl.addEventListener('mousemove', e => {
        if (hoverFrame || e.buttons) return;
        hoverFrame = requestAnimationFrame(() => {
            hoverFrame = null;
            const p = placeUnder(e);
            if (p === hovered) return;
            hovered = p;
            mapEl.classList.toggle('wm-over-place', !!p);
            if (p) mapEl.title = p.name; else mapEl.removeAttribute('title');
        });
    });

    // ── Strava routes ──
    // Fetched once, the first time the layer is switched on.
    let stravaStatus = 'idle';  // idle | loading | ready | error
    function restyleStrava() { stravaLayer.setOptions(stravaStyle()); }

    async function loadStrava() {
        if (stravaStatus !== 'idle') return;
        stravaStatus = 'loading';
        renderChips();
        try {
            const encoded = await fetchStravaPolylines();
            // A few thousand routes take a while to decode and locate, so do
            // it in slices and let the map pan and zoom in between.
            await inSlices(encoded, enc => {
                if (!enc) return;
                const points = decodeWorldPolyline(enc);
                if (!points.length) return;
                state.stravaRoutes.push(makeRoute(points));
                const cells = routeCells(points, locate.near);
                state.stravaCells.push(cells);
                featuresAlong(cells, locate).forEach(f => state.stravaByPart.set(f, (state.stravaByPart.get(f) || 0) + 1));
            });
            stravaStatus = 'ready';
            stravaLayer.redraw();
            countRegions();
            if (compareWanted || (state.mode === 'countries' && state.detail === 'subregions')) loadRegions();
            restyleCountries();
            renderLegend();
            if (footprint && map.hasLayer(stravaLayer)) footprint.redraw();
        } catch (err) {
            console.warn('Strava routes unavailable:', err);
            stravaStatus = 'error';
            map.removeLayer(stravaLayer);
            renderComparison();
        }
        renderChips();
    }

    // ── Footprint / fog ──
    const highwayRoutes = drivenSegments.map(makeRoute);
    let footprint = null;
    const radiusSlider = document.getElementById('radius-slider');
    const routeSlider = document.getElementById('route-radius-slider');
    const footprintSources = () => ({
        points: places,
        routes: map.hasLayer(stravaLayer) ? highwayRoutes.concat(state.stravaRoutes) : highwayRoutes,
    });

    // ── Toolbar: view modes, sliders, layer chips ──
    const modeButtons = document.querySelectorAll('.view-mode-btn[data-mode]');
    const detailButtons = document.querySelectorAll('.view-mode-btn[data-detail]');
    const detailRow = document.getElementById('detail-control');
    const sliderRows = [document.getElementById('radius-control'), document.getElementById('route-radius-control')];
    const chipBar = document.getElementById('wm-layer-chips');

    function setMode(mode) {
        state.mode = mode;
        wmStore(STORAGE.mode, mode);
        modeButtons.forEach(b => {
            const on = b.dataset.mode === mode;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on);
        });
        sliderRows.forEach(r => { if (r) r.hidden = mode === 'countries'; });
        if (detailRow) detailRow.hidden = mode !== 'countries';
        updateMarkerVisibility();
        updateRegionLayer();
        if (mode === 'countries') {
            if (footprint) { map.removeLayer(footprint); footprint = null; }
            countryLayer.addTo(map);
        } else {
            map.removeLayer(countryLayer);
            const opts = { mode, pointKm: +radiusSlider.value, routeKm: +routeSlider.value };
            if (footprint) footprint.setOptions(opts);
            else footprint = new FootprintLayer(footprintSources, opts).addTo(map);
        }
        renderLegend();
    }

    // Footprint and Fog read best uncluttered: their overview hides the
    // markers, which come back once zoomed in far enough to tell them apart.
    function markersHidden() { return state.mode !== 'countries' && map.getZoom() < OVERLAY_MARKER_ZOOM; }
    function updateMarkerVisibility() {
        map.getContainer().classList.toggle('wm-hide-markers', markersHidden());
    }
    map.on('zoomend', () => { updateMarkerVisibility(); renderLegend(); });

    modeButtons.forEach(btn => btn.addEventListener('click', () => {
        if (btn.dataset.mode !== state.mode) setMode(btn.dataset.mode);
    }));

    function setDetail(detail) {
        state.detail = detail;
        wmStore(STORAGE.detail, detail);
        detailButtons.forEach(b => {
            const on = b.dataset.detail === detail;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on);
        });
        updateRegionLayer();
        restyleCountries();
        renderLegend();
    }

    detailButtons.forEach(btn => btn.addEventListener('click', () => {
        if (btn.dataset.detail !== state.detail) setDetail(btn.dataset.detail);
    }));

    [[radiusSlider, 'radius-value', STORAGE.radius, 'pointKm'], [routeSlider, 'route-radius-value', STORAGE.route, 'routeKm']]
        .forEach(([slider, labelId, key, opt]) => {
            if (!slider) return;
            const saved = Number(wmStore(key));
            if (saved >= +slider.min && saved <= +slider.max) slider.value = saved;
            const label = document.getElementById(labelId);
            label.textContent = slider.value;
            // Redraw at most once per frame while dragging.
            let pending = false;
            slider.addEventListener('input', () => {
                label.textContent = slider.value;
                wmStore(key, slider.value);
                if (!footprint || pending) return;
                pending = true;
                requestAnimationFrame(() => { pending = false; if (footprint) footprint.setOptions({ [opt]: +slider.value }); });
            });
        });

    // Layers are remembered as switched off, except defaultOff ones, which
    // are remembered as switched on.
    const shownLayers = new Set((wmStore(STORAGE.layersOn) || '').split(',').filter(Boolean));
    const hiddenLayers = new Set((wmStore(STORAGE.layers) || '').split(',').filter(Boolean));
    PLACE_CATEGORIES.forEach(c => { if (c.defaultOff) hiddenLayers[shownLayers.has(c.id) ? 'delete' : 'add'](c.id); });
    const defaultOff = new Set(PLACE_CATEGORIES.filter(c => c.defaultOff).map(c => c.id));
    const layerFor = id => id === STRAVA_LAYER.id ? stravaLayer : placeGroups[id];

    function renderChips() {
        if (!chipBar) return;
        const chips = PLACE_CATEGORIES.map(c => ({ ...c, count: (placeCounts[c.id] || 0).toLocaleString() }));
        const stravaCount = { idle: '', loading: '…', ready: state.stravaRoutes.length.toLocaleString(), error: 'unavailable' }[stravaStatus];
        chips.push({ ...STRAVA_LAYER, count: stravaCount });
        chipBar.innerHTML = chips.map(c => {
            const on = map.hasLayer(layerFor(c.id));
            const disabled = c.id === STRAVA_LAYER.id && stravaStatus === 'error';
            return `<button type="button" class="wm-chip${on ? ' active' : ''}" data-layer="${c.id}" aria-pressed="${on}"${disabled ? ' disabled' : ''}>
                <span class="wm-chip-symbol" style="color:${c.color}">${c.symbol}</span>${c.label}${c.count ? ` <span class="wm-chip-count">${c.count}</span>` : ''}
            </button>`;
        }).join('');
    }

    chipBar && chipBar.addEventListener('click', e => {
        const chip = e.target.closest('.wm-chip');
        if (!chip || chip.disabled) return;
        const layer = layerFor(chip.dataset.layer);
        if (map.hasLayer(layer)) map.removeLayer(layer); else map.addLayer(layer);
    });

    // Chips and the layer control's checkboxes both land here.
    map.on('layeradd layerremove', e => {
        const id = e.layer === stravaLayer ? STRAVA_LAYER.id
            : Object.keys(placeGroups).find(k => placeGroups[k] === e.layer);
        if (!id) return;
        // A failed Strava fetch switches the layer off; don't remember that as
        // a choice, or it would stay off after the worker recovers.
        if (!(id === STRAVA_LAYER.id && stravaStatus === 'error')) {
            if (e.type === 'layeradd') hiddenLayers.delete(id); else hiddenLayers.add(id);
            if (defaultOff.has(id)) {
                if (e.type === 'layeradd') shownLayers.add(id); else shownLayers.delete(id);
                wmStore(STORAGE.layersOn, [...shownLayers].join(','));
            } else {
                wmStore(STORAGE.layers, [...hiddenLayers].filter(l => !defaultOff.has(l)).join(','));
            }
        }
        if (id === STRAVA_LAYER.id) {
            if (e.type === 'layeradd') loadStrava();
            if (footprint) footprint.redraw();
        }
        renderChips();
    });

    // ── Legend ──
    const legend = L.control({ position: 'bottomright' });
    legend.onAdd = () => L.DomUtil.create('div', 'info legend wm-legend');
    legend.addTo(map);

    function renderLegend() {
        const el = legend.getContainer();
        if (!el) return;
        const swatch = (color, label, outline) => `<div><span class="legend-swatch" style="background:${outline ? 'transparent' : color};${outline ? `border-color:${color}` : ''}"></span> ${label}</div>`;
        if (state.mode === 'countries') {
            const anyStrava = [...state.stravaByPart.keys()].some(f => !regionsShown(f) && countryStatus(f) === 'strava')
                || (map.hasLayer(regionLayer) && [...stravaByRegion.keys()].some(f => regionStatus(f) === 'strava'));
            el.innerHTML = swatch(COUNTRY_COLORS.home, 'Home country')
                + swatch(COUNTRY_COLORS.visited, 'Visited')
                + (anyStrava ? swatch(COUNTRY_COLORS.strava, 'Strava only') : '')
                + swatch('rgba(255,255,255,0.5)', 'Not yet visited', true);
        } else {
            const routes = map.hasLayer(stravaLayer) && stravaStatus === 'ready' ? 'highways &amp; Strava routes' : 'driven highways';
            el.innerHTML = `<div class="wm-legend-note">${state.mode === 'fog' ? 'Cleared' : 'Green'}: within ${radiusSlider.value} km of a place, ${routeSlider.value} km of ${routes}</div>`
                + (markersHidden() ? '<div class="wm-legend-note wm-legend-hint">Zoom in to see the places</div>' : '');
        }
    }
    [radiusSlider, routeSlider].forEach(s => s && s.addEventListener('input', renderLegend));

    // ── Pins vs Strava (temporary) ──
    // Every country and region where the hand-kept data and Strava disagree:
    // Strava has been there but nothing is marked, or something is marked but
    // no Strava route goes there. "Marked" is countries.json for a country,
    // and a pin (or, for US states, the dashboard's visited states) for a
    // region. Strava routes and region boundaries load the first time the
    // section scrolls into view, whatever the map is showing.
    const compareSection = document.getElementById('wm-compare');
    const compareEl = document.getElementById('wm-compare-body');
    let compareWanted = false;
    let compareRows = [];

    function sumParts(name, counts) {
        return (partsByCountry.get(name) || []).reduce((n, f) => n + (counts.get(f) || 0), 0);
    }

    function renderComparison() {
        if (!compareEl || !compareWanted) return;
        if (stravaStatus !== 'ready') {
            compareEl.innerHTML = `<p class="wm-compare-note">${stravaStatus === 'error' ? 'Strava routes are unavailable, so there is nothing to compare.' : 'Loading Strava routes…'}</p>`;
            return;
        }
        const stravaOnly = [], markedOnly = [];
        partsByCountry.forEach((parts, name) => {
            const strava = sumParts(name, state.stravaByPart);
            const pins = sumParts(name, placesByPart);
            const marked = isVisitedCountry(name) || (!listed.has(name) && pins > 0);
            const row = { country: name, region: '', pins, strava, marked: marked ? (listed.has(name) || name === HOME_COUNTRY ? 'Marked visited' : '') : '',
                          names: [], feature: parts.find(f => !f.properties.part) || parts[0] };
            if (strava && !marked) stravaOnly.push(row);
            else if (marked && !strava) markedOnly.push(row);
        });
        regionData.forEach((features, country) => features.forEach(f => {
            const pins = placesByRegion.get(f) || 0;
            const strava = stravaByRegion.get(f) || 0;
            const onDashboard = country === HOME_COUNTRY && (f.properties.aliases || [f.properties.name]).some(a => visitedStates[a] === true);
            const row = { country, region: f.properties.name, pins, strava, marked: onDashboard ? 'US dashboard' : '',
                          names: pinNamesByRegion.get(f) || [], feature: f };
            if (strava && !pins && !onDashboard) stravaOnly.push(row);
            else if ((pins || onDashboard) && !strava) markedOnly.push(row);
        }));
        const byPlace = (a, b) => a.country.localeCompare(b.country) || a.region.localeCompare(b.region);
        stravaOnly.sort(byPlace);
        markedOnly.sort(byPlace);
        compareRows = [...stravaOnly, ...markedOnly];

        const pinText = r => {
            const names = [...new Set(r.names)];  // a peak can be pinned by two lists
            const list = names.slice(0, 3).map(escapeHtml).join(', ') + (names.length > 3 ? `, +${names.length - 3} more` : '');
            return [r.marked, list || (r.pins && !r.region ? `${r.pins} pin${r.pins === 1 ? '' : 's'}` : '')].filter(Boolean).join(' · ') || '—';
        };
        let index = 0;
        const table = (title, hint, rows) => `
            <h3 class="wm-compare-title">${title} <span class="wm-compare-count">${rows.length}</span></h3>
            <p class="wm-compare-note">${hint}</p>
            ${rows.length ? `<div class="table-scroll-wrapper"><table class="travel-table wm-compare-table">
                <thead><tr><th>Country</th><th>Region</th><th>Marked by</th><th>Strava activities</th></tr></thead>
                <tbody>${rows.map(r => `<tr data-row="${index++}" tabindex="0" title="Show on the map">
                    <td>${escapeHtml(r.country)}</td><td>${r.region ? escapeHtml(r.region) : '<em>whole country</em>'}</td>
                    <td>${pinText(r)}</td><td>${r.strava.toLocaleString()}</td></tr>`).join('')}</tbody>
            </table></div>` : '<p class="wm-compare-note">None.</p>'}`;
        const loading = Object.keys(ADMIN1_FILES).some(n => regionLoads.has(n) && !regionData.has(n));
        compareEl.innerHTML = (loading ? '<p class="wm-compare-note">Loading region boundaries…</p>' : '')
            + table('Strava, but not marked', 'A Strava route goes here, but there is no pin and it isn\'t marked visited.', stravaOnly)
            + table('Marked, but no Strava', 'Pinned or marked visited, but no Strava route goes here.', markedOnly);
    }

    function showComparedPlace(row) {
        const b = featureBBox(row.feature.geometry);
        map.fitBounds([[b.s, b.w], [b.n, b.e]], { maxZoom: 9 });
        map.getContainer().scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'center' });
    }
    if (compareEl) {
        compareEl.addEventListener('click', e => {
            const tr = e.target.closest('tr[data-row]');
            if (tr) showComparedPlace(compareRows[+tr.dataset.row]);
        });
        compareEl.addEventListener('keydown', e => {
            const tr = e.target.closest('tr[data-row]');
            if (tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); showComparedPlace(compareRows[+tr.dataset.row]); }
        });
    }
    if (compareSection && 'IntersectionObserver' in window) {
        const observer = new IntersectionObserver(entries => {
            if (!entries.some(e => e.isIntersecting)) return;
            observer.disconnect();
            compareWanted = true;
            renderComparison();
            loadStrava();   // a no-op once loaded; otherwise loads even with the layer off
            loadRegions();
        }, { rootMargin: '200px' });
        observer.observe(compareSection);
    }

    // ── Initial state ──
    PLACE_CATEGORIES.forEach(c => { if (!hiddenLayers.has(c.id)) placeGroups[c.id].addTo(map); });
    if (!hiddenLayers.has(STRAVA_LAYER.id)) stravaLayer.addTo(map);  // → loadStrava() via layeradd
    setDetail(state.detail);
    setMode(state.mode);
    renderChips();

    // After an Edit Mode change on the Tables view: re-read visited countries.
    function refresh(data) {
        indexCountries(data);
        restyleCountries();
        if (state.detail === 'subregions') loadRegions();
        if (compareWanted) renderComparison();
    }
    return { map, refresh };
}

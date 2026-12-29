// ── Cloudflare Worker for j-guyy.github.io ──────────────────────────────────
//
// KV-backed API for Strava activity data, geocoding cache, hunter features
// (counties, tiles, peaks, summits), and travel tracking; D1-backed YouTube
// Music song leaderboard; and an MCP server over all of it at /mcp.
//
// Deploy: wrangler deploy
// Bindings: STRAVA_DATA (KV), STRAVA_KV (KV), MUSIC_DB (D1), FAMILY_DB (D1), CLIENT_ID,
//           CLIENT_SECRET, TRAVEL_PASSWORD, MUSIC_SYNC_TOKEN, GOOGLE_MAPS_KEY (secrets)

const ALLOWED_ORIGIN = 'https://j-guyy.github.io';

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Password',
};

// ── Admin auth ───────────────────────────────────────────────────────────────
// Destructive / expensive endpoints (manual force-sync, rebuild, ride-elev
// backfill, and every hunter reset) require the admin password, supplied via the
// X-Admin-Password header. Same secret as travel edits (TRAVEL_PASSWORD).
// Every /save endpoint requires it too: a visitor's page still computes its
// detection locally but does not persist it. Read-only GETs stay open so the
// page renders without a login.
function isAdmin(request, env) {
    return secretMatches(request.headers.get('X-Admin-Password'), env.TRAVEL_PASSWORD);
}

// Compares in time that depends only on the lengths, not on where the first
// difference is.
function secretMatches(given, secret) {
    if (typeof given !== 'string' || typeof secret !== 'string' || !given || !secret) return false;
    if (given.length !== secret.length) return false;
    let diff = 0;
    for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ secret.charCodeAt(i);
    return diff === 0;
}

function unauthorized() {
    return json({ error: 'Unauthorized' }, 401);
}

// ── KV keys ──────────────────────────────────────────────────────────────────

const ACTIVITIES_KEY = 'strava_activities';
const HR_KEY = 'strava_hr';   // per-activity heart rate histograms (see Heart rate zones)
const GEO_KEY        = 'strava_geo';
const COUNTIES_KEY   = 'strava_counties';
const TILES_KEY      = 'strava_tiles';
const PEAKS_KEY      = 'strava_peaks';
const HIDDEN_PEAKS_KEY = 'strava_hidden_peaks';
const PEAKS_META_KEY = 'strava_peaks_meta';   // { cells } of the last peak cache save
// A page saves the Mountain Hunter caches, and a page whose load
// failed would save an almost empty copy over them (on 2026-10-22 one wiped
// 166 peak cells). A page only ever adds cells and summits, so a save holding
// far fewer than the stored copy is refused (409); /peaks/reset and
// /summits/reset clear the way for a deliberate fresh start.
const SHRINK_GUARD_RATIO = 0.9;
const SHRINK_GUARD_MIN = 10;
function shrinksTooMuch(stored, incoming) {
    return stored >= SHRINK_GUARD_MIN && incoming < stored * SHRINK_GUARD_RATIO;
}

// ── /save body checks ──
// Every /save body must be a JSON object of a bounded size. The peak cell cache
// (~190k peaks) is the one large blob; its limit is KV's own value limit.
const SAVE_MAX_CHARS = 5 * 1024 * 1024;
const PEAKS_SAVE_MAX_CHARS = 25 * 1024 * 1024;
const SAVE_NAME_MAX = 200;   // activity names shown by the page and /mcp

// The parsed body, or null when it is too large, not JSON or not a plain object.
async function readSaveBody(request, maxChars = SAVE_MAX_CHARS) {
    const text = await request.text();
    if (text.length > maxChars) return null;
    let data;
    try { data = JSON.parse(text); } catch { return null; }
    return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
}

function badSaveBody() {
    return json({ error: 'Expected a JSON object within the size limit' }, 400);
}

function capActName(entry) {
    if (entry && typeof entry === 'object' && typeof entry.actName === 'string' && entry.actName.length > SAVE_NAME_MAX) {
        entry.actName = entry.actName.slice(0, SAVE_NAME_MAX);
    }
}

// discoveries: { id: { actId, actName, date } }
function capDiscoveryNames(discoveries) {
    if (!discoveries || typeof discoveries !== 'object') return;
    for (const d of Object.values(discoveries)) capActName(d);
}

// Save for the hunters stored as { <idsField>: [...], processedIds: [...],
// discoveries: {...} }. `rescans` marks the hunters whose page can rescan from
// scratch by design (ecoregions, passes): for them only an empty list is
// refused, where the others refuse any large shrink (see shrinksTooMuch).
async function saveHunterBlob(env, kvKey, data, idsField, { rescans = false } = {}) {
    if (!Array.isArray(data[idsField])) return { error: json({ error: `Expected { ${idsField}: [] }` }, 400) };
    capDiscoveryNames(data.discoveries);
    const stored = await env.STRAVA_DATA.get(kvKey, 'json');
    const before = Array.isArray(stored?.[idsField]) ? stored[idsField].length : 0;
    const after = data[idsField].length;
    if (rescans ? (before >= SHRINK_GUARD_MIN && after === 0) : shrinksTooMuch(before, after)) {
        return { error: json({ ok: false, error: `refused: ${after} ${idsField} would replace ${before}` }, 409) };
    }
    await env.STRAVA_DATA.put(kvKey, JSON.stringify(data));
    if (ACH_FED_BY.has(kvKey)) await env.STRAVA_DATA.delete(ACH_CACHE_KEY);
    return { count: after };
}
const SUMMITS_KEY    = 'strava_summits';
const PARKS_KEY       = 'strava_parks';
const STATE_PARKS_KEY = 'strava_state_parks';
const METRO_HUNTER_KEY = 'strava_metro_hunter';
const ECOREGIONS_KEY  = 'strava_ecoregions';
const PASSES_KEY      = 'strava_passes';
const TILE_STATS_KEY = 'strava_tile_stats';   // { visited, maxCluster, maxSquare } saved with the tiles
const PROGRESS_KEY   = 'strava_progress';     // City / Trail Hunter completion summaries

const TRAVEL_KEYS = {
    highpoints:    'travel_highpoints',
    metros:        'travel_metros',
    parks:         'travel_parks',
    countries:     'travel_countries',
    visitedStates: 'travel_visited_states',
    adk46ers:      'travel_adk46ers',
    northeast115:  'travel_northeast115',
    catskill3500:  'travel_catskill3500',
    lakeGeorge12ster: 'travel_lake_george_12ster',
    adk29ers:      'travel_adk29ers',
    colorado14ers: 'travel_colorado14ers',
    britishIsles:  'travel_british_isles',
    countryHighpoints: 'travel_country_highpoints',
    capitals:      'travel_capitals',
    worldCapitals: 'travel_world_capitals',
};

// Peak lists (Peaks dashboard): type → the field /travel/toggle matches `key`
// against. They store `climbed`, so the stored shape matches the static /data
// JSON files the map/quest pages fall back to. Country highpoints are keyed by
// country because one peak can top several (Everest, Mount Korab, …); a
// country whose mainland high point differs has a second row keyed
// "<country> (Mainland)" (Mulhacén next to Teide). State
// highpoints are a peak list too but predate these and keep their own
// `visited` branch, shared with the US dashboard.
const PEAK_LIST_KEYS = {
    adk46ers:          'name',
    northeast115:      'name',
    catskill3500:      'name',
    lakeGeorge12ster:  'name',
    adk29ers:          'name',
    colorado14ers:     'name',
    britishIsles:      'name',
    countryHighpoints: 'country',
};

// ── Router ───────────────────────────────────────────────────────────────────

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const path = url.pathname;

        // MCP clients connect from anywhere, so /mcp has its own CORS and
        // method handling (see handleMcp).
        if (path === '/mcp') {
            try {
                return await handleMcp(request, env);
            } catch (err) {
                console.error(`mcp failed: ${err.stack || err.message}`);
                return mcpJson(rpcError(null, -32603, 'Internal error'), 500);
            }
        }

        // Family Timeline (private): its own CORS, auth and no-store headers,
        // and the only code that touches FAMILY_DB. See "Family Timeline".
        if (path === '/family' || path.startsWith('/family/')) {
            return await handleFamily(request, env, path);
        }

        if (request.method === 'OPTIONS') {
            return new Response(null, { headers: CORS_HEADERS });
        }

        try {
            // ── Admin auth check ──
            // Lets the client verify a password at login time without mutating
            // anything. Returns 200 if the header matches, 401 otherwise.
            // Failed checks are rate-limited per IP (shared with the family
            // owner login) when FAMILY_DB is bound.
            if (path === '/auth/check' && request.method === 'POST') {
                return await handleAuthCheck(request, env);
            }

            // ── Travel data endpoints ──

            if (path === '/travel/highpoints')      return await handleTravelGet(env, 'highpoints');
            if (path === '/travel/metros')           return await handleTravelGet(env, 'metros');
            if (path === '/travel/parks')            return await handleTravelGet(env, 'parks');
            if (path === '/travel/countries')         return await handleTravelGet(env, 'countries');
            if (path === '/travel/visited-states')    return await handleTravelGet(env, 'visitedStates');
            if (path === '/travel/adk46ers')          return await handleTravelGet(env, 'adk46ers');
            if (path === '/travel/northeast115')      return await handleTravelGet(env, 'northeast115');
            if (path === '/travel/catskill3500')      return await handleTravelGet(env, 'catskill3500');
            if (path === '/travel/lake-george-12ster') return await handleTravelGet(env, 'lakeGeorge12ster');
            if (path === '/travel/adk-29ers')         return await handleTravelGet(env, 'adk29ers');
            if (path === '/travel/colorado14ers')     return await handleTravelGet(env, 'colorado14ers');
            if (path === '/travel/british-isles')     return await handleTravelGet(env, 'britishIsles');
            if (path === '/travel/country-highpoints') return await handleTravelGet(env, 'countryHighpoints');
            if (path === '/travel/capitals')          return await handleTravelGet(env, 'capitals');
            if (path === '/travel/world-capitals')    return await handleTravelGet(env, 'worldCapitals');

            if (path === '/travel/toggle' && request.method === 'POST') {
                return await handleTravelToggle(request, env);
            }
            if (path === '/travel/seed' && request.method === 'POST') {
                return await handleTravelSeed(request, env);
            }

            // ── Activity endpoints ──

            if (path === '/activities/all') {
                return await handleGetAll(env);
            }
            if (path === '/activities/sync' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                // The SyncRunner Durable Object runs the sync itself, so it
                // keeps going after the page that asked for it closes. Without
                // the binding (a dashboard paste), sync inside this request.
                // ?light=1 (the app's "Sync now"): read only Strava's newest
                // page, and answer with what changed instead of every activity.
                // &full=1 (its "Full sync"): every page, still answered with
                // what changed.
                const light = url.searchParams.get('light') === '1';
                const full = url.searchParams.get('full') === '1';
                if (!env.SYNC_RUNNER) return handleSyncStream(env, { light, full });
                const join = url.searchParams.get('join') === '1';
                const q = new URLSearchParams();
                if (join) q.set('join', '1');
                if (light) q.set('light', '1');
                if (full) q.set('full', '1');
                return await callSyncRunner(env, `/sync${q.size ? `?${q}` : ''}`);
            }
            if (path === '/activities/sync/status') {
                if (!isAdmin(request, env)) return unauthorized();
                if (!env.SYNC_RUNNER) return json({ state: 'idle', running: false });
                return await callSyncRunner(env, '/status');
            }
            if (path === '/activities/rebuild' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                // The stored list stays until the new one is fetched, so a
                // Strava failure cannot leave the store empty.
                return await handleSync(env, { rebuild: true });
            }
            if (path === '/activities/backfill-elev' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                return await handleBackfillElev(env);
            }
            if (path === '/hr/all' && request.method === 'GET') {
                return await handleHrAll(env);
            }
            if (path === '/activities/by-country' && request.method === 'GET') {
                return await handleActivitiesByCountry(env, url.searchParams.getAll('country'), {
                    regions: url.searchParams.getAll('region'), group: url.searchParams.get('group'),
                });
            }
            if (path === '/activities/near' && request.method === 'GET') {
                return await handleActivitiesNear(env, url.searchParams);
            }
            if (path === '/polylines/all') {
                const stored = await env.STRAVA_DATA.get(ACTIVITIES_KEY, 'json');
                if (!stored) return json([]);
                return json((stored.slim || []).map(a => a.p || ''));
            }

            // ── Geocoding cache ──

            if (path === '/geo/all') {
                const geo = await env.STRAVA_DATA.get(GEO_KEY, 'json');
                return json(geo || {});
            }
            if (path === '/geo/save' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                const incoming = await readSaveBody(request);
                if (!incoming) return badSaveBody();
                // Merged, never replaced, so an empty body cannot wipe the cache.
                const geo = mergeGeo(await env.STRAVA_DATA.get(GEO_KEY, 'json'), incoming);
                await env.STRAVA_DATA.put(GEO_KEY, JSON.stringify(geo));
                return json({ ok: true, keys: Object.keys(geo).length });
            }
            if (path === '/geo/reset' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                await env.STRAVA_DATA.delete(GEO_KEY);
                return json({ ok: true });
            }

            // ── County Hunter ──
            // Data: { fips: [...], processedIds: [...], discoveries: { fips: { actId, actName, date } } }

            if (path === '/counties/all') {
                const data = await env.STRAVA_DATA.get(COUNTIES_KEY, 'json');
                return json(data || { fips: [], processedIds: [], discoveries: {} });
            }
            if (path === '/counties/save' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                const data = await readSaveBody(request);
                if (!data) return badSaveBody();
                const saved = await saveHunterBlob(env, COUNTIES_KEY, data, 'fips');
                return saved.error || json({ ok: true, counties: saved.count });
            }
            if (path === '/counties/reset' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                await env.STRAVA_DATA.delete(COUNTIES_KEY);
                return json({ ok: true });
            }

            // ── Tile Hunter ──
            // Data: { tiles: [...], processedIds: [...] }

            if (path === '/tiles/all') {
                const data = await env.STRAVA_DATA.get(TILES_KEY, 'json');
                return json(data || { tiles: [], processedIds: [] });
            }
            if (path === '/tiles/save' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                const data = await readSaveBody(request);
                if (!data) return badSaveBody();
                if (!Array.isArray(data.tiles)) return json({ error: 'Expected { tiles: [] }' }, 400);
                const storedTiles = await env.STRAVA_DATA.get(TILES_KEY, 'json');
                const tilesBefore = Array.isArray(storedTiles?.tiles) ? storedTiles.tiles.length : 0;
                if (shrinksTooMuch(tilesBefore, data.tiles.length)) {
                    return json({ ok: false, error: `refused: ${data.tiles.length} tiles would replace ${tilesBefore}` }, 409);
                }
                await env.STRAVA_DATA.put(TILES_KEY, JSON.stringify(data));
                // The page computes max cluster / square anyway, so it sends
                // them along and /summary never has to. A save without valid
                // stats (an older cached page) must drop the previous ones or
                // they would describe a tile list that no longer exists.
                const stats = cleanTileStats(data.stats, data.tiles.length);
                if (stats) await env.STRAVA_DATA.put(TILE_STATS_KEY, JSON.stringify(stats));
                else await env.STRAVA_DATA.delete(TILE_STATS_KEY);
                return json({ ok: true, tiles: data.tiles.length });
            }
            if (path === '/tiles/reset' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                await env.STRAVA_DATA.delete(TILES_KEY);
                await env.STRAVA_DATA.delete(TILE_STATS_KEY);
                return json({ ok: true });
            }

            // ── City / Trail Hunter progress ──
            // Their completion is computed in the browser from Overpass / COTrex
            // data and never stored, so the page saves just a tiny summary per
            // city / trail region for /summary to surface.
            // Data: { city: { <configKey>: { name, complete, partial, total, pct, ts } }, trail: { … } }

            if (path === '/progress/all') {
                const data = await env.STRAVA_DATA.get(PROGRESS_KEY, 'json');
                return json(data || { city: {}, trail: {} });
            }
            if (path === '/progress/save' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                return await handleProgressSave(request, env);
            }
            if (path === '/progress/reset' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                await env.STRAVA_DATA.delete(PROGRESS_KEY);
                return json({ ok: true });
            }

            // ── Weekly Goals (app #goals, js/goals.js) ──
            // The weekly targets per sport; progress is worked out on the page
            // from the activities, so only the targets are stored.

            if (path === '/goals/all') {
                const data = await env.STRAVA_DATA.get(GOALS_KEY, 'json');
                return json(data || {});
            }
            if (path === '/goals/save' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                return await handleGoalsSave(request, env);
            }

            // ── Mountain Hunter — peak cell cache ──
            // Data: { cells: { "lat,lng": { peaks: [...], ts, failed? } } }

            if (path === '/peaks/all') {
                // Passed through as stored: the blob holds ~190k peaks, and
                // parsing + re-serializing it costs the worker time and memory.
                const text = await env.STRAVA_DATA.get(PEAKS_KEY);
                return new Response(text || '{"cells":{}}', {
                    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
                });
            }
            if (path === '/peaks/save' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                const data = await readSaveBody(request, PEAKS_SAVE_MAX_CHARS);
                if (!data) return badSaveBody();
                const cells = Object.keys(data.cells || {}).length;
                const meta = await env.STRAVA_DATA.get(PEAKS_META_KEY, 'json');
                if (shrinksTooMuch(meta?.cells || 0, cells)) {
                    return json({ ok: false, error: `refused: ${cells} cells would replace ${meta.cells}` }, 409);
                }
                await env.STRAVA_DATA.put(PEAKS_KEY, JSON.stringify(data));
                await env.STRAVA_DATA.put(PEAKS_META_KEY, JSON.stringify({ cells }));
                return json({ ok: true, cells });
            }
            if (path === '/peaks/reset' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                await env.STRAVA_DATA.delete(PEAKS_KEY);
                await env.STRAVA_DATA.delete(PEAKS_META_KEY);
                return json({ ok: true });
            }

            // ── Mountain Hunter — hidden (sub-peak) list ──
            // Data: { ids: [osmPeakId, ...] }

            if (path === '/peaks/hidden/all') {
                const data = await env.STRAVA_DATA.get(HIDDEN_PEAKS_KEY, 'json');
                return json(data || { ids: [] });
            }
            if (path === '/peaks/hidden/save' && request.method === 'POST') {
                // Hiding sub-peaks is an owner edit (Mountain Hunter edit mode).
                if (!isAdmin(request, env)) return unauthorized();
                const data = await request.json();
                await env.STRAVA_DATA.put(HIDDEN_PEAKS_KEY, JSON.stringify({ ids: data.ids || [] }));
                return json({ ok: true, count: (data.ids || []).length });
            }

            // ── Park Hunter ──
            // Data: { ids: [...], processedIds: [...], discoveries: { id: { actId, actName, date } } }

            if (path === '/parks/all') {
                const data = await env.STRAVA_DATA.get(PARKS_KEY, 'json');
                return json(data || { ids: [], processedIds: [], discoveries: {} });
            }
            if (path === '/parks/save' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                const data = await readSaveBody(request);
                if (!data) return badSaveBody();
                const saved = await saveHunterBlob(env, PARKS_KEY, data, 'ids');
                return saved.error || json({ ok: true, parks: saved.count });
            }
            if (path === '/parks/reset' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                await env.STRAVA_DATA.delete(PARKS_KEY);
                return json({ ok: true });
            }

            // ── State Park Hunter ──
            if (path === '/state-parks/all') {
                const data = await env.STRAVA_DATA.get(STATE_PARKS_KEY, 'json');
                return json(data || { ids: [], processedIds: [], discoveries: {} });
            }
            if (path === '/state-parks/save' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                const data = await readSaveBody(request);
                if (!data) return badSaveBody();
                const saved = await saveHunterBlob(env, STATE_PARKS_KEY, data, 'ids');
                return saved.error || json({ ok: true, parks: saved.count });
            }
            if (path === '/state-parks/reset' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                await env.STRAVA_DATA.delete(STATE_PARKS_KEY);
                return json({ ok: true });
            }

            // ── Metro Hunter ──
            // Data: { ids: [...], processedIds: [...], discoveries: { id: { actId, actName, date } } }

            if (path === '/metro-hunter/all') {
                const data = await env.STRAVA_DATA.get(METRO_HUNTER_KEY, 'json');
                return json(data || { ids: [], processedIds: [], discoveries: {} });
            }
            if (path === '/metro-hunter/save' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                const data = await readSaveBody(request);
                if (!data) return badSaveBody();
                const saved = await saveHunterBlob(env, METRO_HUNTER_KEY, data, 'ids');
                return saved.error || json({ ok: true, metros: saved.count });
            }
            if (path === '/metro-hunter/reset' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                await env.STRAVA_DATA.delete(METRO_HUNTER_KEY);
                return json({ ok: true });
            }

            // ── Ecoregion Hunter — EPA Level IV ecoregions ──
            // Data: { v, codes: [L4 code], processedIds: [...], discoveries: { code: { actId, actName, date } } }

            if (path === '/ecoregions/all') {
                const data = await env.STRAVA_DATA.get(ECOREGIONS_KEY, 'json');
                return json(data || { codes: [], processedIds: [], discoveries: {} });
            }
            if (path === '/ecoregions/save' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                const data = await readSaveBody(request);
                if (!data || !Array.isArray(data.codes) || !Array.isArray(data.processedIds)
                    || typeof data.discoveries !== 'object' || data.discoveries === null) {
                    return json({ error: 'Expected { codes: [], processedIds: [], discoveries: {} }' }, 400);
                }
                const saved = await saveHunterBlob(env, ECOREGIONS_KEY, data, 'codes', { rescans: true });
                return saved.error || json({ ok: true, ecoregions: saved.count });
            }
            if (path === '/ecoregions/reset' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                await env.STRAVA_DATA.delete(ECOREGIONS_KEY);
                return json({ ok: true });
            }

            // ── Pass Hunter — Colorado mountain pass crossings (cycling) ──
            // Data: { ids: [...], processedIds: [...], discoveries: { passId: { actId, actName, date } } }

            if (path === '/passes/all') {
                const data = await env.STRAVA_DATA.get(PASSES_KEY, 'json');
                return json(data || { ids: [], processedIds: [], discoveries: {} });
            }
            if (path === '/passes/save' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                const data = await readSaveBody(request);
                if (!data) return badSaveBody();
                const saved = await saveHunterBlob(env, PASSES_KEY, data, 'ids', { rescans: true });
                return saved.error || json({ ok: true, passes: saved.count });
            }
            if (path === '/passes/reset' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                await env.STRAVA_DATA.delete(PASSES_KEY);
                return json({ ok: true });
            }

            // ── Mountain Hunter — summit detection cache ──
            // Data: { visits: { peakId: [{ actId, actName, actType, date }] }, processedIds: [...] }

            if (path === '/summits/all') {
                const data = await env.STRAVA_DATA.get(SUMMITS_KEY, 'json');
                return json(data || { visits: {}, processedIds: [] });
            }
            if (path === '/summits/save' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                const data = await readSaveBody(request);
                if (!data) return badSaveBody();
                // visits: { peakId: [{ actId, actName, actType, date }] }
                for (const list of Object.values(data.visits || {})) {
                    if (Array.isArray(list)) list.forEach(capActName);
                }
                const stored = await env.STRAVA_DATA.get(SUMMITS_KEY, 'json');
                const before = Object.keys(stored?.visits || {}).length;
                const after = Object.keys(data.visits || {}).length;
                if (shrinksTooMuch(before, after)) {
                    return json({ ok: false, error: `refused: ${after} summited peaks would replace ${before}` }, 409);
                }
                await env.STRAVA_DATA.put(SUMMITS_KEY, JSON.stringify(data));
                // Summits are found by the page, not after a sync, so a new list
                // peak (a state high point) must not wait out the feed's cache.
                if (after > before) await env.STRAVA_DATA.delete(ACH_CACHE_KEY);
                return json({ ok: true, peaks: after });
            }
            if (path === '/summits/reset' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                await env.STRAVA_DATA.delete(SUMMITS_KEY);
                return json({ ok: true });
            }

            // Summited peaks with their coordinates. The summit cache keys visits
            // by OSM id only, so this joins it with the peak cell cache for pages
            // outside strava.html (the Peaks dashboard) that match their own lists
            // against Strava without downloading every cached peak.
            if (path === '/summits/peaks' && request.method === 'GET') {
                return await handleSummitedPeaks(env);
            }

            // ── Hunter summary ──
            // Headline numbers for every hunter, derived at read time from the
            // blobs above so the app home grid / strava.html overview can show
            // them without loading multi-MB geojson client-side. Public-read like
            // the other GETs.

            if (path === '/summary' && request.method === 'GET') {
                return await handleSummary(env);
            }

            // ── Latest achievements (homepage feed; see "Achievements") ──
            if (path === '/achievements' && request.method === 'GET') {
                return await handleAchievements(env);
            }

            // ── Google Maps key for the About page's 3D globe ──
            // Kept as the GOOGLE_MAPS_KEY secret so it isn't in the public repo.
            // The browser still sees it, so Google's own limits are the real
            // protection (Map Tiles API only, site-restricted, 30 loads a day);
            // the Origin check just keeps casual scrapers out.
            if (path === '/maps/key' && request.method === 'GET') {
                return handleMapsKey(request, env);
            }

            // ── Music (YouTube Music song leaderboard) ──
            // The daily GitHub Action (scripts/ytmusic/sync_history.py) reads
            // /music/state, works out the plays since its last run, and posts
            // them to /music/plays. Both need MUSIC_SYNC_TOKEN (or the admin
            // password); the leaderboard itself is public-read.

            if (path === '/music/leaderboard' && request.method === 'GET') {
                return await handleMusicLeaderboard(url, env);
            }
            if (path === '/music/state' && request.method === 'GET') {
                if (!isMusicWriter(request, env)) return unauthorized();
                return await handleMusicState(env);
            }
            if (path === '/music/plays' && request.method === 'POST') {
                if (!isMusicWriter(request, env)) return unauthorized();
                return await handleMusicPlays(request, env);
            }
            // One-off Google Takeout backfill (music.html's owner-only Import
            // button); admin password only.
            if (path === '/music/import' && request.method === 'POST') {
                if (!isAdmin(request, env)) return unauthorized();
                return await handleMusicImport(request, env);
            }

            // ── Mountain Hunter — server-side Overpass proxy ──
            // Fetches peaks for a 5°×5° cell from Overpass on behalf of the client,
            // avoiding browser IP rate-limits. Tries two mirrors with a short gap.

            if (path === '/peaks/fetch' && request.method === 'GET') {
                return await handlePeaksFetch(url);
            }

            return json({ error: 'Not found' }, 404);

        } catch (err) {
            // The detail stays in the worker log; callers get no internal text.
            console.error(`${request.method} ${path} failed: ${err.stack || err.message}`);
            return json({ error: 'Internal error' }, 500);
        }
    },

    // ── Scheduled (cron) automatic sync ──────────────────────────────────────
    // Keeps KV fresh server-side, independent of anyone loading the page. The
    // page no longer auto-syncs on load, so this is the sole automatic sync.
    // Configure the cadence as a Cron Trigger in the Cloudflare dashboard
    // (Workers → strava-worker → Settings → Triggers). Currently set to once
    // daily at 00:00 UTC: `0 0 * * *`.
    async scheduled(event, env, ctx) {
        // The quarter-hourly cron only collects heart rate history (see Heart
        // rate zones); the nightly one syncs. The user worker runs its own
        // heart rate cron (USER_HR_CRON) itself and never passes it here.
        if (event?.cron === HR_CRON) {
            ctx.waitUntil(backfillHeartRate(env)
                .then(r => console.log(`heart rate backfill: ${JSON.stringify(r)}`))
                .catch(err => console.log(`heart rate backfill failed: ${err.message}`)));
            return;
        }
        // Through the SyncRunner when bound, so the cron and a manual "Sync
        // now" never run at the same time (a manual sync joins the cron's).
        if (env.SYNC_RUNNER) {
            ctx.waitUntil(callSyncRunner(env, '/start?geocode=1')
                .catch(err => console.log(`scheduled sync failed to start: ${err.message}`)));
            return;
        }
        ctx.waitUntil(
            syncActivities(env)
                .then(r => {
                    console.log(`scheduled sync: ${r.newActivities} new, ${r.updated} updated, ${r.removed} removed`);
                    return geocodeAfterSync(env, r.slim);
                })
                .catch(err => console.log(`scheduled sync failed: ${err.message}`))
        );
    },
};

// ── Hunter summary ───────────────────────────────────────────────────────────
//
// Response shape (any hunter whose blob is missing or unreadable is null; city
// and trail are null until the page has computed and saved their progress —
// see /progress/save):
//   { generatedAt,
//     activities: { total, syncedAt },
//     county:   { visited, total },
//     park:     { visited, total, stateParks, stateParksTotal },
//     metro:    { visited, total },
//     ecoregion: { visited, total, l3Visited, l3Total },
//     tile:     { visited, maxCluster, maxSquare },
//     mountain: { summited, summits },
//     pass:     { climbed, total },
//     city:  { key, name, pct, complete, partial, total, ts } | null,
//     trail: { … same … } | null }
//
// Totals mirror the constants in js/strava.js (county stats bar, FEDERAL_PARK_TOTAL,
// STATE_PARK_TOTAL, METRO_TOTAL); keep them in step. Ecoregion totals are
// what the hunter counts from its boundary files: 967 lower-48 Level IV + 20
// Alaska regions, and 85 + 20 Level III.
const SUMMARY_TOTALS = { counties: 3233, parks: 897, stateParks: 5895, metros: 200, ecoL4: 987, ecoL3: 105 };

// Browsers/CDNs may reuse a summary for a few minutes — the numbers only move
// when someone opens a hunter and it saves new detections.
const SUMMARY_CACHE_SECONDS = 300;

async function handleSummary(env) {
    return json(await buildSummary(env), 200, { 'Cache-Control': `public, max-age=${SUMMARY_CACHE_SECONDS}` });
}

async function buildSummary(env) {
    const kv = env.STRAVA_DATA;
    const [activitiesText, counties, parks, stateParks, metros, tileStats, summits, hidden, passes, progress, ecoregions] =
        await Promise.all([
            kv.get(ACTIVITIES_KEY, 'text'),
            kv.get(COUNTIES_KEY, 'json'),
            kv.get(PARKS_KEY, 'json'),
            kv.get(STATE_PARKS_KEY, 'json'),
            kv.get(METRO_HUNTER_KEY, 'json'),
            kv.get(TILE_STATS_KEY, 'json'),
            kv.get(SUMMITS_KEY, 'json'),
            kv.get(HIDDEN_PEAKS_KEY, 'json'),
            kv.get(PASSES_KEY, 'json'),
            kv.get(PROGRESS_KEY, 'json'),
            kv.get(ECOREGIONS_KEY, 'json'),
        ]);

    // Each hunter is derived independently so one malformed blob can't blank
    // the whole summary.
    const safe = (fn) => { try { return fn(); } catch (e) { console.log(`summary: ${e.message}`); return null; } };
    const count = (arr) => (Array.isArray(arr) ? arr.length : 0);

    return {
        generatedAt: Date.now(),
        activities: safe(() => summarizeActivities(activitiesText)),
        county: counties ? { visited: count(counties.fips), total: SUMMARY_TOTALS.counties } : null,
        park: (parks || stateParks) ? {
            visited: count(parks?.ids),
            total: SUMMARY_TOTALS.parks,
            stateParks: count(stateParks?.ids),
            stateParksTotal: SUMMARY_TOTALS.stateParks,
        } : null,
        metro: metros ? { visited: count(metros.ids), total: SUMMARY_TOTALS.metros } : null,
        ecoregion: ecoregions ? safe(() => summarizeEcoregions(ecoregions.codes)) : null,
        tile: await safeAsync(() => summarizeTileStats(env, tileStats)),
        mountain: summits ? safe(() => summarizeSummits(summits, hidden)) : null,
        pass: passes ? {
            climbed: Object.keys(passes.discoveries || {}).length || count(passes.ids),
            total: count(passes.catalogIds) || null,
        } : null,
        city: safe(() => headlineProgress(progress?.city)),
        trail: safe(() => headlineProgress(progress?.trail)),
    };
}

// Every Level IV code starts with its Level III code ("21a" → "21"), so the
// Level III count needs no boundary data.
function summarizeEcoregions(codes) {
    const l4 = Array.isArray(codes) ? codes.filter(c => typeof c === 'string') : [];
    const l3 = new Set(l4.map(c => (/^\d+/.exec(c) || [''])[0]).filter(Boolean));
    return { visited: l4.length, total: SUMMARY_TOTALS.ecoL4, l3Visited: l3.size, l3Total: SUMMARY_TOTALS.ecoL3 };
}

async function safeAsync(fn) {
    try { return await fn(); } catch (e) { console.log(`summary: ${e.message}`); return null; }
}

// Tile stats come precomputed from the page's last /tiles/save (a few bytes, no
// CPU). Only tile data saved before that existed falls back to the old
// read-time computation over the whole tile list, memoised per isolate.
async function summarizeTileStats(env, stats) {
    if (stats) return stats;
    const tiles = await env.STRAVA_DATA.get(TILES_KEY, 'json');
    return tiles ? summarizeTilesMemo(tiles.tiles || []) : null;
}

// Accepts { visited, maxCluster, maxSquare } only when they are sane integers
// and `visited` matches the tile count actually saved.
function cleanTileStats(stats, tileCount) {
    if (!stats || typeof stats !== 'object') return null;
    const { visited, maxCluster, maxSquare } = stats;
    const ok = (v) => Number.isInteger(v) && v >= 0 && v <= tileCount;
    if (visited !== tileCount || !ok(maxCluster) || !ok(maxSquare)) return null;
    return { visited, maxCluster, maxSquare };
}

// ── City / Trail Hunter progress ─────────────────────────────────────────────

// Weekly Goals: { v: 2, history: [{ from, goals }], goals, savedAt }. Each
// history entry is a set of targets that applies from the week starting
// `from` (a Monday, YYYY-MM-DD) until the next entry's week, so a change
// starts from a chosen week instead of rewriting every past week; the first
// entry's `from` is '' (every week before the next entry). `goals` is the set
// in effect this week, for older copies of the page. goals = { <sport>:
// { time: h, dist: mi, vert: ft } }; sports and metrics are fixed lists
// (GOAL_SPORTS / GOAL_METRICS in js/goals.js); a target of 0 or missing means
// no target. A v1 record ({ goals } only) reads as one entry from ''.
const GOALS_KEY = 'strava_goals';
const GOAL_SPORTS = { run: ['time', 'dist'], ride: ['time'], hike: ['time', 'dist'], climb: ['vert'], strength: ['time'] };   // climb = Foot & Ski Vert
const GOAL_METRICS = { time: 100, dist: 2000, vert: 200000 };   // metric → largest weekly target
const GOAL_HISTORY_MAX = 520;   // ten years of weekly changes

// One set of targets, validated; a string error when it isn't valid.
function cleanGoalSet(input) {
    if (!input || typeof input !== 'object') return 'Invalid goals';
    const goals = {};
    for (const [sport, metrics] of Object.entries(GOAL_SPORTS)) {
        const g = input[sport];
        if (!g || typeof g !== 'object') continue;
        const out = {};
        for (const metric of metrics) {
            const max = GOAL_METRICS[metric];
            const v = Number(g[metric]);
            if (g[metric] === undefined || g[metric] === null || g[metric] === '') continue;
            if (!(v >= 0 && v <= max)) return `Invalid ${sport} ${metric}`;
            if (v > 0) out[metric] = Math.round(v * 10) / 10;
        }
        goals[sport] = out;
    }
    return goals;
}

// Monday (YYYY-MM-DD) of the week holding a UTC date.
function goalMondayUTC(d = new Date()) {
    const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7)));
    return m.toISOString().slice(0, 10);
}

function goalHistoryOf(record) {
    if (Array.isArray(record?.history)) return record.history;
    return record?.goals ? [{ from: '', goals: record.goals }] : [];
}

function goalsInEffect(history, week) {
    let cur = history[0]?.goals || {};
    for (const h of history) if (h.from <= week) cur = h.goals;
    return cur;
}

async function handleGoalsSave(request, env) {
    const body = await readSaveBody(request);
    if (!body) return badSaveBody();
    let history;
    if (Array.isArray(body.history)) {
        if (!body.history.length || body.history.length > GOAL_HISTORY_MAX) return json({ error: 'Invalid history' }, 400);
        history = [];
        for (const h of body.history) {
            const from = h?.from ?? '';
            if (from !== '' && !(typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from))) return json({ error: 'Invalid week' }, 400);
            if (history.length && from <= history[history.length - 1].from) return json({ error: 'Weeks out of order' }, 400);
            const goals = cleanGoalSet(h.goals);
            if (typeof goals === 'string') return json({ error: goals }, 400);
            history.push({ from, goals });
        }
    } else if (body.goals && typeof body.goals === 'object') {
        // An older page sends one set: it starts this week, earlier weeks keep theirs.
        const goals = cleanGoalSet(body.goals);
        if (typeof goals === 'string') return json({ error: goals }, 400);
        const from = goalMondayUTC();
        const stored = goalHistoryOf(await env.STRAVA_DATA.get(GOALS_KEY, 'json'));
        history = stored.filter(h => h.from < from);
        history.push({ from: history.length ? from : '', goals });
    } else {
        return badSaveBody();
    }
    const record = { v: 2, history, goals: goalsInEffect(history, goalMondayUTC()), savedAt: Date.now() };
    await env.STRAVA_DATA.put(GOALS_KEY, JSON.stringify(record));
    return json({ ok: true, ...record });
}

const PROGRESS_KINDS = ['city', 'trail'];

// Merge one { kind, key, name, complete, partial, total, pct } report into the
// stored summaries. Admin-only like the other /save endpoints; every field is
// still validated and the blob stays tiny (bounded number of short keys).
async function handleProgressSave(request, env) {
    const body = await readSaveBody(request);
    if (!body) return badSaveBody();
    const key = typeof body.key === 'string' && /^[a-z0-9-]{1,40}$/.test(body.key) ? body.key : null;
    const int = (v) => (Number.isInteger(v) && v >= 0 && v <= 1e7 ? v : null);
    const complete = int(body.complete), partial = int(body.partial), total = int(body.total);
    const pct = Number(body.pct);
    if (!PROGRESS_KINDS.includes(body.kind) || !key || complete === null || partial === null ||
        total === null || !(pct >= 0 && pct <= 100)) {
        return json({ error: 'Invalid progress' }, 400);
    }
    const name = String(body.name || key).slice(0, 60);
    const stored = (await env.STRAVA_DATA.get(PROGRESS_KEY, 'json')) || {};
    const group = stored[body.kind] || {};
    if (!group[key] && Object.keys(group).length >= 20) return json({ error: 'Too many entries' }, 400);
    group[key] = { name, complete, partial, total, pct: Math.round(pct * 10) / 10, ts: Date.now() };
    stored[body.kind] = group;
    await env.STRAVA_DATA.put(PROGRESS_KEY, JSON.stringify(stored));
    return json({ ok: true });
}

// The card shows one entry per hunter: the most recently computed city / trail
// region (the one the owner last looked at).
function headlineProgress(group) {
    let best = null;
    for (const [key, v] of Object.entries(group || {})) {
        if (v && (!best || v.ts > best.ts)) best = { key, ...v };
    }
    return best;
}

// The activity store is several MB of polylines; parsing it all just for two
// numbers is wasteful. The record is written as { slim, total, lastActivityTime,
// syncedAt } (see syncActivities), so the counters sit at the tail.
function summarizeActivities(text) {
    if (!text) return null;
    const tail = text.slice(-400);
    const total = tail.match(/"total":(\d+)/);
    const synced = tail.match(/"syncedAt":(\d+)/);
    if (!total) return null;
    return { total: Number(total[1]), syncedAt: synced ? Number(synced[1]) : null };
}

// Same definitions as computeClusters / computeSquares in js/strava.js: a
// cluster tile has all 4 neighbours visited, clusters are its connected
// components, and the max square is the largest fully-visited N×N block.
// Tiles are "x,y" z14 keys; packed into one small integer (z14 has 2^14
// tiles per axis) so the set lookups stay cheap for tens of thousands of tiles.
function summarizeTiles(tileKeys) {
    const B = 14, M = (1 << B) - 1;   // pack (x, y) as x << 14 | y — a small int
    const set = new Set();
    for (const k of tileKeys) {
        const s = String(k), c = s.indexOf(',');
        const x = +s.slice(0, c), y = +s.slice(c + 1);
        if (c > 0 && x >= 0 && y >= 0 && x <= M && y <= M && (x | 0) === x && (y | 0) === y) {
            set.add((x << B) | y);
        }
    }

    // Neighbours are only looked up after an explicit edge check, so a packed
    // key never wraps into the next row.
    const interior = new Set();
    for (const v of set) {
        const x = v >> B, y = v & M;
        if (y > 0 && y < M && x > 0 && x < M &&
            set.has(v - 1) && set.has(v + 1) && set.has(v - (1 << B)) && set.has(v + (1 << B))) {
            interior.add(v);
        }
    }
    let maxCluster = 0;
    const seen = new Set();
    const queue = [];
    for (const start of interior) {
        if (seen.has(start)) continue;
        seen.add(start);
        queue.length = 0;
        queue.push(start);
        for (let head = 0; head < queue.length; head++) {
            const v = queue[head];
            const x = v >> B, y = v & M;
            // Interior tiles are never on the grid edge, so ±1 / ±row is safe.
            if (x < M) { const n = v + (1 << B); if (interior.has(n) && !seen.has(n)) { seen.add(n); queue.push(n); } }
            if (x > 0) { const n = v - (1 << B); if (interior.has(n) && !seen.has(n)) { seen.add(n); queue.push(n); } }
            if (y < M) { const n = v + 1;        if (interior.has(n) && !seen.has(n)) { seen.add(n); queue.push(n); } }
            if (y > 0) { const n = v - 1;        if (interior.has(n) && !seen.has(n)) { seen.add(n); queue.push(n); } }
        }
        if (queue.length > maxCluster) maxCluster = queue.length;
    }

    // Row-major (y, then x) so left/top/top-left are ready before each tile:
    // re-pack as y << 14 | x and let a native Int32Array sort order them.
    const rowMajor = new Int32Array(set.size);
    let i = 0;
    for (const v of set) rowMajor[i++] = ((v & M) << B) | (v >> B);
    rowMajor.sort();
    const dp = new Map();
    let maxSquare = 0;
    for (let j = 0; j < rowMajor.length; j++) {
        const k = rowMajor[j];
        const x = k & M, y = k >> B;
        const left    = x > 0 ? dp.get(k - 1) || 0 : 0;
        const top     = y > 0 ? dp.get(k - (1 << B)) || 0 : 0;
        const topLeft = x > 0 && y > 0 ? dp.get(k - (1 << B) - 1) || 0 : 0;
        const n = Math.min(left, top, topLeft) + 1;
        dp.set(k, n);
        if (n > maxSquare) maxSquare = n;
    }

    return { visited: set.size, maxCluster, maxSquare };
}

// The cluster/square pass is the only non-trivial work in /summary (~20ms for
// 30k tiles), so a warm isolate reuses the last result while the tile list is
// unchanged. Tiles are only ever appended (a reset deletes the key), so length
// plus the two end keys identify the list.
let tileSummaryMemo = null;
function summarizeTilesMemo(tileKeys) {
    const sig = `${tileKeys.length}|${tileKeys[0]}|${tileKeys[tileKeys.length - 1]}`;
    if (tileSummaryMemo?.sig !== sig) tileSummaryMemo = { sig, stats: summarizeTiles(tileKeys) };
    return tileSummaryMemo.stats;
}

// Summited = peaks with at least one recorded visit, minus the ones the owner
// has hidden as sub-peaks (the client's "Peaks Summited" stat does the same).
function summarizeSummits(summits, hidden) {
    const hiddenIds = new Set((hidden?.ids || []).map(Number));
    let summited = 0, total = 0;
    for (const [peakId, visits] of Object.entries(summits.visits || {})) {
        if (!Array.isArray(visits) || !visits.length || hiddenIds.has(Number(peakId))) continue;
        summited++;
        total += visits.length;
    }
    return { summited, summits: total };
}

// Response: { peaks: [{ id, name, lat, lng, ele, activities, first, last }] }
// where first/last are { actId, actName, date } and activities counts distinct
// activities (a visit is one lap). Sub-peaks the owner hid are left out, like
// in summarizeSummits. A summited peak missing from the cell cache (its cell
// was reset) has no coordinates and is skipped until Mountain Hunter refetches it.
async function handleSummitedPeaks(env) {
    const peaks = await listSummitedPeaks(env);
    return json({ peaks }, 200, { 'Cache-Control': `public, max-age=${SUMMARY_CACHE_SECONDS}` });
}

async function listSummitedPeaks(env) {
    const [summits, peakCache, hidden] = await Promise.all([
        env.STRAVA_DATA.get(SUMMITS_KEY, 'json'),
        env.STRAVA_DATA.get(PEAKS_KEY, 'json'),
        env.STRAVA_DATA.get(HIDDEN_PEAKS_KEY, 'json'),
    ]);
    const visits = summits?.visits || {};
    const hiddenIds = new Set((hidden?.ids || []).map(Number));
    const peaks = [];
    const seen = new Set();
    // Hiker summits (data/hiker-summits.json) aren't in the cell cache; the
    // summit cache carries them as extraPeaks.
    const sources = Object.values(peakCache?.cells || {}).concat({ peaks: summits?.extraPeaks || [] });
    for (const cell of sources) {
        for (const p of cell.peaks || []) {
            const id = Number(p.id);
            const pvs = visits[id];
            if (!Array.isArray(pvs) || !pvs.length || hiddenIds.has(id) || seen.has(id)) continue;
            seen.add(id);
            const sorted = [...pvs].sort((a, b) => String(a.date).localeCompare(String(b.date))
                || (Number(a.actId) || 0) - (Number(b.actId) || 0));
            const brief = v => ({ actId: v.actId, actName: v.actName, date: v.date });
            peaks.push({
                id, name: p.name || '', lat: p.lat, lng: p.lng, ele: p.ele,
                activities: new Set(pvs.map(v => v.actId)).size,
                first: brief(sorted[0]),
                last: brief(sorted[sorted.length - 1]),
            });
        }
    }
    return peaks;
}

// ── Mountain Hunter — Overpass proxy ─────────────────────────────────────────

async function tryOverpass(mirror, query, cell) {
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), 22000);
    try {
        const res = await fetch(`${mirror}?data=${encodeURIComponent(query)}`, {
            signal: controller.signal,
            headers: { 'User-Agent': 'MountainHunter/1.0 (j-guyy.github.io)' },
        });
        clearTimeout(abort);
        if (!res.ok) throw new Error(`HTTP ${res.status} from ${mirror}`);
        const data = await res.json();
        if (data.remark) throw new Error(`remark from ${mirror}: ${data.remark}`);
        return { mirror, data };
    } catch (err) {
        clearTimeout(abort);
        // Re-throw with the mirror tagged for clean per-mirror logging in the caller.
        if (err.name === 'AbortError') throw new Error(`aborted (22s) from ${mirror}`);
        throw err;
    }
}

// The page asks for 2.5° cells with a 0.5° pad on each side (3.5° boxes, see
// planMountainCells in js/strava.js) and splits them smaller on failure. The
// pad can put a box up to 0.5° past the ±90 / ±180 edges.
const PEAKS_FETCH_MAX_DEG = 5;
const PEAKS_FETCH_EDGE_PAD = 1;
const PEAKS_FETCH_EPSILON = 1e-6;

async function handlePeaksFetch(url) {
    const bound = (name) => {
        const raw = url.searchParams.get(name);
        return raw === null || raw.trim() === '' ? NaN : Number(raw);
    };
    const s = bound('south'), w = bound('west'), n = bound('north'), e = bound('east');
    if (![s, w, n, e].every(Number.isFinite)) return json({ error: 'missing or invalid bounds' }, 400);
    const maxLat = 90 + PEAKS_FETCH_EDGE_PAD, maxLon = 180 + PEAKS_FETCH_EDGE_PAD;
    if (s < -maxLat || n > maxLat || w < -maxLon || e > maxLon || s >= n || w >= e) {
        return json({ error: 'bounds out of range' }, 400);
    }
    if (n - s > PEAKS_FETCH_MAX_DEG + PEAKS_FETCH_EPSILON || e - w > PEAKS_FETCH_MAX_DEG + PEAKS_FETCH_EPSILON) {
        return json({ error: `bounds larger than ${PEAKS_FETCH_MAX_DEG} degrees` }, 400);
    }

    const cell = `(${s},${w},${n},${e})`;
    // Race every mirror in parallel — first success wins. Wall clock max is one
    // attempt's worth (~22s), well under Cloudflare's 30s limit, and we get the
    // benefit of any mirror responding fast without random-mirror bad luck.
    // Only named peaks: unnamed ones are dropped below anyway, and leaving them
    // out keeps dense ranges (High Peaks, Lake District, Sawatch) within the
    // timeout instead of failing the whole cell.
    const query = `[out:json][timeout:20];(node["natural"="peak"]["ele"]["name"](${s},${w},${n},${e});node["natural"="volcano"]["ele"]["name"](${s},${w},${n},${e}););out body;`;
    const mirrors = [
        'https://overpass-api.de/api/interpreter',
        'https://overpass.private.coffee/api/interpreter',
        'https://overpass.kumi.systems/api/interpreter',
    ];

    let winner;
    try {
        winner = await Promise.any(mirrors.map(m => tryOverpass(m, query, cell)));
    } catch (err) {
        // AggregateError — every mirror failed. Log each so we know whether it
        // was rate-limit, timeout, or remark.
        for (const e of err.errors || [err]) {
            console.log(`peaks/fetch ${cell}: ${e.message}`);
        }
        return json({ peaks: [], failed: true, errors: (err.errors || [err]).map(e => e.message) });
    }

    const peaks = (winner.data.elements || [])
        .filter(el => {
            const v = parseFloat(el.tags?.ele);
            if (isNaN(v) || v <= 0) return false;
            const name = el.tags?.name || el.tags?.['name:en'] || '';
            return name !== '' && name !== 'Unnamed Peak';
        })
        .map(el => ({
            id:   el.id,
            name: el.tags?.name || el.tags?.['name:en'] || '',
            lat:  el.lat,
            lng:  el.lon,
            ele:  parseFloat(el.tags.ele),
        }));
    console.log(`peaks/fetch ${cell}: ${peaks.length} peaks from ${winner.mirror}`);
    return json({ peaks });
}

// ── Travel data handlers ─────────────────────────────────────────────────────

async function handleTravelGet(env, type) {
    const data = await env.STRAVA_DATA.get(TRAVEL_KEYS[type], 'json');
    return json(data || (type === 'visitedStates' ? {} : type === 'countries' ? {} : []));
}

async function handleTravelToggle(request, env) {
    const body = await request.json();
    const { password, type, key, continent } = body;

    if (!secretMatches(password, env.TRAVEL_PASSWORD)) {
        return json({ error: 'Invalid password' }, 401);
    }

    if (!type || !key || !TRAVEL_KEYS[type]) {
        return json({ error: 'Missing or invalid type/key' }, 400);
    }

    const kvKey = TRAVEL_KEYS[type];
    const data = await env.STRAVA_DATA.get(kvKey, 'json');
    if (!data) {
        return json({ error: 'No data found — run /travel/seed first' }, 404);
    }

    let toggled = false;

    if (type === 'visitedStates') {
        if (key in data) {
            data[key] = !data[key];
            toggled = true;
        }
    } else if (type === 'countries') {
        if (!continent) {
            return json({ error: 'continent is required for countries' }, 400);
        }
        const continentMap = {
            northAmerica: 'northAmericanCountries',
            southAmerica: 'southAmericanCountries',
            europe: 'europeanCountries',
            asia: 'asianCountries',
            africa: 'africanCountries',
            oceania: 'oceaniaCountries',
        };
        const arrayKey = continentMap[continent];
        if (!arrayKey || !data[arrayKey]) {
            return json({ error: 'Invalid continent' }, 400);
        }
        const item = data[arrayKey].find(c => c.name === key);
        if (item) {
            item.visited = !item.visited;
            toggled = true;
        }
    } else if (type === 'highpoints' || type === 'capitals') {
        const item = data.find(p => p.state === key);
        if (item) {
            item.visited = !item.visited;
            toggled = true;
        }
    } else if (type === 'worldCapitals') {
        const item = data.find(c => c.country === key);
        if (item) {
            item.visited = !item.visited;
            toggled = true;
        }
    } else if (type === 'metros') {
        const rank = parseInt(key, 10);
        const item = data.find(m => m.rank === rank);
        if (item) {
            item.visited = !item.visited;
            toggled = true;
        }
    } else if (type === 'parks') {
        const item = data.find(p => p.name === key);
        if (item) {
            item.visited = !item.visited;
            toggled = true;
        }
    } else if (PEAK_LIST_KEYS[type]) {
        const field = PEAK_LIST_KEYS[type];
        const item = data.find(p => p[field] === key);
        if (item) {
            item.climbed = !item.climbed;
            toggled = true;
        }
    }

    if (!toggled) {
        return json({ error: `Item not found: ${key}` }, 404);
    }

    await env.STRAVA_DATA.put(kvKey, JSON.stringify(data));
    await refreshAchievementsAfter(env, 'travel toggle');
    return json({ ok: true, type, key, toggled: true });
}

async function handleTravelSeed(request, env) {
    const body = await request.json();
    const { password, type, data } = body;

    if (!secretMatches(password, env.TRAVEL_PASSWORD)) {
        return json({ error: 'Invalid password' }, 401);
    }

    if (!type || !data || !TRAVEL_KEYS[type]) {
        return json({ error: 'Missing or invalid type/data' }, 400);
    }

    await env.STRAVA_DATA.put(TRAVEL_KEYS[type], JSON.stringify(data));
    await refreshAchievementsAfter(env, 'travel save');
    return json({ ok: true, type, seeded: true });
}

// ── Strava activity handlers ─────────────────────────────────────────────────

const SYNC_MAX_PAGES = 500;        // 100,000 activities at 200 per page
const SYNC_SHRINK_SHARE = 0.1;     // a sync that drops more than this share …
const SYNC_SHRINK_MIN = 20;        // … and more than this many activities is skipped
const SYNC_LIGHT_PAGE = 200;       // a light sync reads Strava's newest page only

async function handleGetAll(env) {
    const stored = await env.STRAVA_DATA.get(ACTIVITIES_KEY, 'json');
    if (!stored) return json({ slim: [], total: 0, lastActivityTime: null });
    return json(stored);
}

// Full list refresh: re-fetch the athlete's entire activity list (200 per call,
// cheap) and rebuild the slim store from scratch. This captures edits — renames,
// corrected elevation, sport-type changes — and deletions on existing
// activities, not just brand-new ones, because we no longer rely on Strava's
// `after` filter or carry stale copies forward. The only enriched field is each
// ride's `eh` (elev_high), which isn't in the list payload — that costs one
// detail call per ride — so we preserve it by activity ID across the refresh.
// Core sync routine, shared by the JSON, streaming, and cron entry points.
// `onProgress(fetched, page)` (optional) is called after each page is fetched so
// callers can stream progress. Returns the stored record plus new/updated/removed
// tallies. Throws (without writing) on any list error so a partial fetch can
// never clobber good data.
// `rebuild` (/activities/rebuild) starts every ride's `eh` afresh and may
// shrink the list by any amount; it still never stores an empty one.
//
// `light` (the app's "Sync now"): read only Strava's newest page (newest
// first) and merge it into the stored list — one Strava call instead of one
// per 200 activities. The page covers every activity from its oldest start
// time on, so within that window it replaces the stored copies and drops any
// it no longer lists (deleted on Strava); older activities stay as stored.
// Edits to or deletions of activities older than the page wait for the next
// full sync (the nightly cron). With nothing stored yet it runs a full sync.
//
// `onSaved(result)` is called once the new list is in KV, before attribution
// and hunter detection, so a watching page can be told it's done without
// waiting for them. Every result carries `changes` (see syncChanges) so a
// page that already holds the previous list needn't download the whole one.
async function syncActivities(env, onProgress, { rebuild = false, light = false, onSaved = null } = {}) {
    const stored = await env.STRAVA_DATA.get(ACTIVITIES_KEY, 'json')
        || { slim: [], total: 0, lastActivityTime: null };
    if (light && !stored.slim.length && !(stored.indoor || []).length) light = false;

    const token = await getAccessToken(env);

    if (light) return lightSync(env, stored, token, onProgress, onSaved);

    const all = [];
    let page = 1;
    // Strava can return a short page that is not the last, so only an empty
    // page ends the list. The page bound stops a list that never ends.
    while (page <= SYNC_MAX_PAGES) {
        const params = new URLSearchParams({ per_page: '200', page: String(page) });
        const res = await fetch(`https://www.strava.com/api/v3/activities?${params}`, {
            headers: { Authorization: `Bearer ${token}` }
        });
        if (!res.ok) throw new Error(`Strava list error ${res.status} on page ${page}`);
        const batch = await res.json();
        if (!Array.isArray(batch)) throw new Error(`Strava returned non-array on page ${page}`);
        if (batch.length === 0) break;
        all.push(...batch);
        if (onProgress) onProgress(all.length, page);
        page++;
    }
    if (page > SYNC_MAX_PAGES) throw new Error(`Strava list did not end after ${SYNC_MAX_PAGES} pages`);

    // Safety net: never let an unexpectedly empty response wipe a populated store.
    if (all.length === 0 && stored.slim.length > 0) {
        return { ...stored, newActivities: 0, updated: 0, removed: 0, skipped: 'empty response', changes: syncChanges(stored, stored) };
    }
    // Same for a list that comes back much shorter (a partial answer from
    // Strava): keep the stored one. /activities/rebuild is the deliberate way
    // to accept a large drop.
    // `all` holds every activity and stored.slim only those with GPS, so the
    // stored count to compare with is `total`.
    const storedCount = Math.max(Number(stored.total) || 0, stored.slim.length);
    const lost = storedCount - all.length;
    if (!rebuild && lost > SYNC_SHRINK_MIN && lost > storedCount * SYNC_SHRINK_SHARE) {
        console.log(`sync skipped: ${all.length} activities would replace ${storedCount}`);
        return { ...stored, newActivities: 0, updated: 0, removed: 0, skipped: `list shrank from ${storedCount} to ${all.length}`, changes: syncChanges(stored, stored) };
    }

    const total = all.length;
    const slim = slimActivities(all);
    const indoor = indoorActivities(all);

    // Index the previous store by id to preserve each ride's backfilled high
    // point (re-deriving eh would mean a detail call per ride) and to tally what
    // changed for the post-sync summary.
    const prevById = new Map(stored.slim.map(a => [a.i, a]));
    for (const a of slim) {
        const prev = prevById.get(a.i);
        if (!rebuild && prev && prev.eh !== undefined) a.eh = prev.eh;
    }

    let newestTime = null;
    for (const a of all) {
        const ts = Math.floor(new Date(a.start_date).getTime() / 1000);
        if (ts && (!newestTime || ts > newestTime)) newestTime = ts;
    }

    let newActivities = 0, updated = 0;
    for (const a of slim) {
        const prev = prevById.get(a.i);
        if (!prev) newActivities++;
        // An activity stored before distance was (no `di`) isn't an edit.
        else if (prev.n !== a.n || prev.e !== a.e || prev.t !== a.t ||
            (prev.di !== undefined && prev.di !== a.di)) updated++;
    }
    const slimIds = new Set(slim.map(a => a.i));
    let removed = 0;
    for (const id of prevById.keys()) if (!slimIds.has(id)) removed++;

    // `indoor` goes before the counters: summarizeActivities reads them from
    // the record's tail.
    const record = { slim, indoor, total, lastActivityTime: newestTime, syncedAt: Date.now() };
    await env.STRAVA_DATA.put(ACTIVITIES_KEY, JSON.stringify(record));
    all.length = 0;
    const result = { ...record, newActivities, updated, removed, changes: syncChanges(stored, record) };
    return afterSyncSaved(env, result, onSaved);
}

// One Strava page, newest first, merged into the stored record (see `light`
// above syncActivities).
async function lightSync(env, stored, token, onProgress, onSaved) {
    const params = new URLSearchParams({ per_page: String(SYNC_LIGHT_PAGE), page: '1' });
    const res = await fetch(`https://www.strava.com/api/v3/activities?${params}`, {
        headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) throw new Error(`Strava list error ${res.status} on page 1`);
    const batch = await res.json();
    if (!Array.isArray(batch)) throw new Error('Strava returned non-array on page 1');
    if (onProgress) onProgress(batch.length, 1);
    // An empty newest page with activities stored is a bad answer, not a
    // deleted history: keep what's stored.
    if (batch.length === 0) {
        return { ...stored, newActivities: 0, updated: 0, removed: 0, skipped: 'empty response',
            changes: syncChanges(stored, stored) };
    }

    const slimNew = slimActivities(batch);
    const indoorNew = indoorActivities(batch);
    // The window the page covers: everything from its oldest start on. A
    // short page is the whole list, so it covers everything.
    let from = 0;
    if (batch.length >= SYNC_LIGHT_PAGE) {
        from = Infinity;
        for (const a of [...slimNew, ...indoorNew]) if (a.s && a.s < from) from = a.s;
        if (from === Infinity) from = 0;
    }
    const inWindow = a => (a.s || 0) >= from;

    const prevSlim = new Map(stored.slim.map(a => [a.i, a]));
    for (const a of slimNew) {
        const prev = prevSlim.get(a.i);
        if (prev && prev.eh !== undefined) a.eh = prev.eh;
    }
    const newIds = new Set([...slimNew, ...indoorNew].map(a => a.i));
    // Newest first, as a full sync stores them: the page, then older ones.
    const slim = [...slimNew, ...stored.slim.filter(a => !inWindow(a) && !newIds.has(a.i))];
    const indoor = [...indoorNew, ...(stored.indoor || []).filter(a => !inWindow(a) && !newIds.has(a.i))];

    const prevAll = new Map([...(stored.indoor || []), ...stored.slim].map(a => [a.i, a]));
    let newActivities = 0, updated = 0;
    for (const a of slimNew) {
        const prev = prevSlim.get(a.i);
        if (!prev) newActivities++;
        else if (prev.n !== a.n || prev.e !== a.e || prev.t !== a.t ||
            (prev.di !== undefined && prev.di !== a.di)) updated++;
    }
    for (const a of indoorNew) if (!prevAll.has(a.i)) newActivities++;
    // Only the GPS list's removals are reported, as a full sync does.
    let removed = 0;
    for (const a of stored.slim) if (inWindow(a) && !newIds.has(a.i)) removed++;

    // `total` counts every activity; the stored count outside the window is
    // its total less what the window held.
    const storedCount = Math.max(Number(stored.total) || 0, stored.slim.length + (stored.indoor || []).length);
    const total = Math.max(slim.length + indoor.length,
        storedCount - [...prevAll.values()].filter(inWindow).length + batch.length);
    let newestTime = stored.lastActivityTime || null;
    for (const a of batch) {
        const ts = Math.floor(new Date(a.start_date).getTime() / 1000);
        if (ts && (!newestTime || ts > newestTime)) newestTime = ts;
    }

    const record = { slim, indoor, total, lastActivityTime: newestTime, syncedAt: Date.now() };
    await env.STRAVA_DATA.put(ACTIVITIES_KEY, JSON.stringify(record));
    const result = { ...record, newActivities, updated, removed, light: true, changes: syncChanges(stored, record) };
    return afterSyncSaved(env, result, onSaved);
}

// What changed between two stored records, for a page holding `before`:
// { base: before.syncedAt, slim / indoor: added or changed activities,
//   removed: ids gone from either list }. Both lists are stored newest first
// (by start time), so the page re-sorts after applying them.
function syncChanges(before, after) {
    const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
    const diff = (prevList, nextList) => {
        const prev = new Map((prevList || []).map(a => [a.i, a]));
        return (nextList || []).filter(a => !same(prev.get(a.i), a));
    };
    const nextIds = new Set([...(after.slim || []), ...(after.indoor || [])].map(a => a.i));
    const removed = [...(before.slim || []), ...(before.indoor || [])]
        .map(a => a.i).filter(id => !nextIds.has(id));
    return {
        base: before.syncedAt || null,
        slim: diff(before.slim, after.slim),
        indoor: diff(before.indoor, after.indoor),
        removed,
    };
}

// After a sync has stored its list: tell the caller, then bring attribution
// and the hunters up to date.
async function afterSyncSaved(env, result, onSaved) {
    if (onSaved) {
        try { await onSaved(result); } catch (e) { console.log(`sync onSaved failed: ${e.message}`); }
    }
    const { slim } = result;

    // Keep hunter discovery attribution (the activity name shown for a county/
    // park/metro/pass discovery or peak summit) in step with renames. Best-effort
    // — never fail the sync over it.
    const nameById = new Map(slim.map(a => [a.i, a.n]));
    try {
        await refreshAttribution(env, nameById);
    } catch (e) {
        console.log(`attribution refresh failed: ${e.message}`);
    }

    // Bring the hunters up to date with the new activities, so they don't wait
    // for someone to open them on the site. (A full sync has already dropped
    // Strava's full list, so detection has the isolate's memory to itself.)
    let hunters = null;
    try {
        hunters = await detectHuntersAfterSync(env, slim);
        console.log(`hunters after sync: ${JSON.stringify(hunters)}`);
    } catch (e) {
        console.log(`hunter detection failed: ${e.message}`);
    }

    return { ...result, hunters };
}

// Non-streaming entry point (used by /activities/rebuild).
async function handleSync(env, options) {
    return json(await syncActivities(env, undefined, options));
}

// Streaming entry point for the manual force-sync: emits one NDJSON line per
// page fetched ({type:'progress', fetched}) so the client can drive a real
// progress bar, then a final {type:'done', …result} (or {type:'error'}).
function handleSyncStream(env, { light = false, full = false } = {}) {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const enc = new TextEncoder();
    const send = (obj) => writer.write(enc.encode(JSON.stringify(obj) + '\n')).catch(() => {});

    (async () => {
        try {
            let told = false;
            const tell = (result) => { told = true; return send(doneMessage(result, light)); };
            const result = await syncActivities(env, (fetched) => send({ type: 'progress', fetched }),
                { light: light && !full, onSaved: tell });
            if (!told) await tell(result);
        } catch (e) {
            send({ type: 'error', error: e.message });
        } finally {
            await writer.close().catch(() => {});
        }
    })();

    return new Response(readable, {
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/x-ndjson' },
    });
}

// ── Background sync runner (Durable Object) ──────────────────────────────────
//
// A manual "Sync now" used to run inside the page's request, so leaving the
// page (or backgrounding the app) cancelled it part-way. The SyncRunner — one
// instance, named 'strava-sync' — runs the sync from an alarm instead, which
// lives on its own (up to 15 minutes) whoever is watching. Pages watch a run
// over an NDJSON stream: POST /sync starts a run (or joins the one already
// going) and streams {type:'progress', fetched} per Strava page, a
// {type:'ping'} every few seconds, and finally {type:'done', …result} or
// {type:'error'}. POST /sync?join=1 only joins: when nothing is running it
// answers with one {type:'idle', status} line, so a page that comes back
// after a run finished can pick up its result. The last run's status (no
// activity list — that is in KV) is kept in the object's storage for
// GET /status. Configured in wrangler.toml (binding SYNC_RUNNER + migration).

const SYNC_PING_MS = 5000;

async function callSyncRunner(env, path) {
    const stub = env.SYNC_RUNNER.get(env.SYNC_RUNNER.idFromName('strava-sync'));
    const res = await stub.fetch(`https://sync-runner${path}`, { method: 'POST' });
    return new Response(res.body, {
        status: res.status,
        headers: { ...CORS_HEADERS, 'Content-Type': res.headers.get('Content-Type') || 'application/json' },
    });
}

export class SyncRunner {
    constructor(state, env) {
        this.state = state;
        this.env = env;
        // The pages watching this run: stream writer → whether it asked for
        // only the changes (?light=1) rather than the whole activity list.
        this.watchers = new Map();
        this.running = false;      // true while alarm() is syncing
        this.finishing = false;    // the list is stored and reported; hunters still running
        this.next = null;          // a run asked for while finishing: { light, geocode }
        this.fetched = 0;          // activities fetched so far in this run
    }

    async getStatus() {
        return (await this.state.storage.get('status')) || { state: 'idle' };
    }

    // A run is going, or about to (the alarm is set but hasn't fired yet).
    async isRunning() {
        return this.running || (await this.state.storage.getAlarm()) !== null;
    }

    async fetch(request) {
        const url = new URL(request.url);
        const running = await this.isRunning();
        const join = url.searchParams.get('join') === '1';
        // `light` asks for the changes-only answer, and a light run unless
        // `full` asks for every page.
        const light = url.searchParams.get('light') === '1';
        const lightRun = light && url.searchParams.get('full') !== '1';
        const geocode = url.searchParams.get('geocode') === '1';
        if (url.pathname === '/status') {
            const status = await this.getStatus();
            // Storage still saying 'running' with no run going means the run
            // was cut off (e.g. a deploy reset the object mid-sync). While
            // finishing, the run is done as far as pages are concerned.
            const busy = running && !this.finishing;
            const state = !running && status.state === 'running' ? 'interrupted' : status.state;
            return json({ ...status, state, running: busy || !!this.next, fetched: busy ? this.fetched : status.fetched });
        }
        if (url.pathname === '/start' || url.pathname === '/sync') {
            // The last run has stored and reported its list and is only
            // bringing the hunters up to date: a join gets its outcome, and a
            // new request runs once it's through (a full one wins over light).
            if (this.finishing) {
                if (!join) {
                    this.next = {
                        light: this.next ? this.next.light && lightRun : lightRun,
                        geocode: !!(this.next?.geocode || geocode),
                    };
                } else if (!this.next) {
                    return ndjsonResponse(JSON.stringify({ type: 'idle', status: await this.getStatus() }) + '\n');
                }
                if (url.pathname === '/start') return json({ ok: true, joined: true });
                return this.watch(light);
            }
            if (!running) {
                if (join) {
                    const status = await this.getStatus();
                    const state = status.state === 'running' ? 'interrupted' : status.state;
                    return ndjsonResponse(JSON.stringify({ type: 'idle', status: { ...status, state } }) + '\n');
                }
                await this.queue({ light: lightRun, geocode });
            }
            if (url.pathname === '/start') return json({ ok: true, joined: running });
            return this.watch(light);
        }
        return json({ error: 'Not found' }, 404);
    }

    // Set up a run for the alarm. `light` reads Strava's newest page only
    // (the app's Sync now); the nightly run (?geocode=1) is full and also
    // looks up start places afterwards.
    async queue({ light = false, geocode = false }) {
        const now = Date.now();
        this.fetched = 0;
        await this.state.storage.put('status', {
            state: 'running', startedAt: now, updatedAt: now, fetched: 0,
            ...(geocode ? { geocode } : {}), ...(light ? { light } : {}),
        });
        await this.state.storage.setAlarm(now);
    }

    // A stream for one page; it starts with how far the run has got.
    watch(light = false) {
        const { readable, writable } = new TransformStream();
        const writer = writable.getWriter();
        this.watchers.set(writer, light);
        this.send(writer, { type: 'progress', fetched: this.finishing ? 0 : this.fetched });
        return ndjsonResponse(readable);
    }

    send(writer, obj) {
        // A page that went away fails the write; stop writing to it. The run
        // itself carries on.
        writer.write(new TextEncoder().encode(JSON.stringify(obj) + '\n'))
            .catch(() => this.watchers.delete(writer));
    }

    broadcast(obj) {
        for (const writer of this.watchers.keys()) this.send(writer, obj);
    }

    // End every watching page's stream.
    release() {
        for (const writer of this.watchers.keys()) writer.close().catch(() => {});
        this.watchers.clear();
    }

    async alarm() {
        if (this.running) return;
        this.running = true;
        const { startedAt = Date.now(), geocode = false, light = false } = await this.getStatus();
        let synced = null;
        let reported = false;
        // Pings keep a watching page's stream visibly alive between pages, so
        // the page can tell a quiet stream from a dead one.
        const ping = setInterval(() => this.broadcast({ type: 'ping' }), SYNC_PING_MS);
        // Once the list is stored: record the outcome and answer the watching
        // pages, then let attribution and the hunters run on without them.
        const report = async (result) => {
            if (reported) return;
            reported = true;
            const now = Date.now();
            await this.state.storage.put('status', {
                state: 'done', startedAt, updatedAt: now, finishedAt: now,
                fetched: result.total, total: result.total, syncedAt: result.syncedAt,
                newActivities: result.newActivities, updated: result.updated, removed: result.removed,
                ...(result.skipped ? { skipped: result.skipped } : {}),
                ...(light ? { light } : {}),
            });
            console.log(`sync${light ? ' (light)' : ''}: ${result.newActivities} new, ${result.updated} updated, ${result.removed} removed`);
            for (const [writer, wantsChanges] of this.watchers) this.send(writer, doneMessage(result, wantsChanges));
            this.release();
            this.finishing = true;
        };
        try {
            const result = await syncActivities(this.env, (fetched) => {
                this.fetched = fetched;
                this.broadcast({ type: 'progress', fetched });
                this.state.storage.put('status', { state: 'running', startedAt, updatedAt: Date.now(), fetched, ...(light ? { light } : {}) })
                    .catch(() => {});
            }, { light, onSaved: report });
            await report(result);
            synced = result.slim;
        } catch (e) {
            if (!reported) {
                const now = Date.now();
                await this.state.storage.put('status', {
                    state: 'error', startedAt, updatedAt: now, finishedAt: now, fetched: this.fetched, error: e.message,
                }).catch(() => {});
                this.broadcast({ type: 'error', error: e.message });
            }
            console.log(`sync failed: ${e.message}`);
        } finally {
            clearInterval(ping);
            this.running = false;
            this.finishing = false;
            const next = this.next;
            this.next = null;
            // A sync asked for while this one finished: its pages are
            // already watching, and the alarm starts it.
            if (next) await this.queue(next).catch(e => console.log(`next sync failed to start: ${e.message}`));
            else this.release();
        }
        // After the run is reported done, so no page waits on Nominatim.
        if (geocode && synced) await geocodeAfterSync(this.env, synced);
    }
}

// The final line for one watching page: only what changed when it asked for
// that (?light=1), else the whole stored list as before.
function doneMessage(result, wantsChanges) {
    const { hunters, changes, slim, indoor, ...rest } = result;
    return wantsChanges
        ? { type: 'done', ...rest, changes }
        : { type: 'done', ...rest, slim, indoor };
}

function ndjsonResponse(body) {
    return new Response(body, { headers: { ...CORS_HEADERS, 'Content-Type': 'application/x-ndjson' } });
}

// Re-resolve the denormalized `actName` stored in each hunter's discovery blob
// against the freshly-synced activity names, keyed by activity id, and rewrite
// the blob only if something changed. This couples the worker to the discovery
// shapes the client writes:
//   counties/parks/state-parks/metro-hunter/ecoregions/passes → { discoveries: { key: { actId, actName, … } } }
//   summits → { visits: { peakId: [ { actId, actName, … } ] } }
async function refreshAttribution(env, nameById) {
    const apply = (entry) => {
        if (!entry || entry.actId == null) return false;
        const live = nameById.get(entry.actId);
        // Only overwrite with a real name; keep the existing label for deleted
        // activities (id no longer in the store) or blank names.
        if (live && live !== entry.actName) { entry.actName = live; return true; }
        return false;
    };

    const flatKeys = [COUNTIES_KEY, PARKS_KEY, STATE_PARKS_KEY, METRO_HUNTER_KEY, ECOREGIONS_KEY, PASSES_KEY];
    for (const key of flatKeys) {
        const blob = await env.STRAVA_DATA.get(key, 'json');
        if (!blob || !blob.discoveries) continue;
        let changed = false;
        for (const d of Object.values(blob.discoveries)) {
            if (apply(d)) changed = true;
        }
        if (changed) await env.STRAVA_DATA.put(key, JSON.stringify(blob));
    }

    const summits = await env.STRAVA_DATA.get(SUMMITS_KEY, 'json');
    if (summits && summits.visits) {
        let changed = false;
        for (const visits of Object.values(summits.visits)) {
            if (!Array.isArray(visits)) continue;
            for (const v of visits) {
                if (apply(v)) changed = true;
            }
        }
        if (changed) await env.STRAVA_DATA.put(SUMMITS_KEY, JSON.stringify(summits));
    }
}

// ── Hunter detection after a sync ────────────────────────────────────────────
//
// County, Park (federal + state), Metro, Tile and Ecoregion Hunter used to
// update only when their map was opened on the site, so their results (and
// the MCP server's answers) lagged until then. Every sync — the nightly cron,
// "Sync now", rebuild, and each invited user's sync through user-worker.js —
// now runs the same detection here for activities a hunter hasn't processed
// yet, so they are current without a visit. The page still runs its own
// detection when a map opens; it finds nothing left to do.
//
// Each detector must match its counterpart in js/strava.js so both find the
// same places (change one, change the other):
//   polygon hunters  ↔ detectCountiesAsync / detectParksAsync / detectMetrosAsync
//   tiles            ↔ detectTilesAsync, plus computeClusters / computeSquares
//                      (summarizeTiles) for the stats saved with them
//   ecoregions       ↔ initEcoregionMap / detectEcoregionsAsync
//
// Detection is incremental (processedIds), so a run that stops early loses
// nothing: at most HUNTER_DETECT_MAX activities per hunter per sync, oldest
// first, which a hunter that has never run (a newly invited user) catches up
// on over a few syncs or a page visit. Results are merged into the latest
// stored copy (any visitor's page may have saved meanwhile) and never replace a
// stored first visit; a hunter reset meanwhile is left reset. A failure is
// logged and never fails the sync.

const HUNTER_DETECT_MAX = 500;

// Mirrors DISCOVERY_ORDER in js/strava.js: a hunter blob stamped with it has
// first visits picked in byStartTime order.
const DISCOVERY_ORDER = 1;

function byStartTime(a, b) {
    return (a.d || '').localeCompare(b.d || '')
        || ((a.s && b.s) ? a.s - b.s : 0)
        || (Number(a.i) || 0) - (Number(b.i) || 0);
}

function discoveryOrderStamp(slim) {
    return slim.some(a => a.s) ? DISCOVERY_ORDER : 0;
}

// decodePolyline in js/strava.js, as a flat [lat, lng, lat, lng, …] array.
function decodePolylineFlat(encoded) {
    const out = [];
    let index = 0, lat = 0, lng = 0;
    while (index < encoded.length) {
        let b, shift = 0, result = 0;
        do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        lat += (result & 1) ? ~(result >> 1) : (result >> 1);
        shift = 0; result = 0;
        do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        lng += (result & 1) ? ~(result >> 1) : (result >> 1);
        out.push(lat / 1e5, lng / 1e5);
    }
    return Float64Array.from(out);
}

// Decoded once per sync and shared by every hunter.
function routePoints(act, cache) {
    let pts = cache.get(act.i);
    if (!pts) { pts = decodePolylineFlat(act.p); cache.set(act.i, pts); }
    return pts;
}

// pointInRing in js/strava.js, over a flat [lng, lat, …] ring.
function pointInFlatRing(lat, lng, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 2; i < ring.length; j = i, i += 2) {
        const xi = ring[i], yi = ring[i + 1], xj = ring[j], yj = ring[j + 1];
        if ((yi > lat) !== (yj > lat) && lng < (xj - xi) * (lat - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}

function flatRing(ring) {
    const out = new Float64Array(ring.length * 2);
    for (let i = 0; i < ring.length; i++) { out[2 * i] = ring[i][0]; out[2 * i + 1] = ring[i][1]; }
    return out;
}

function ringBox(ring, box) {
    for (let i = 0; i < ring.length; i += 2) {
        const x = ring[i], y = ring[i + 1];
        if (x < box.minLng) box.minLng = x;
        if (x > box.maxLng) box.maxLng = x;
        if (y < box.minLat) box.minLat = y;
        if (y > box.maxLat) box.maxLat = y;
    }
    return box;
}

const emptyBox = () => ({ minLng: Infinity, maxLng: -Infinity, minLat: Infinity, maxLat: -Infinity });

// buildSpatialIndex in js/strava.js: a 1° grid ("lng,lat" of the cell's floor)
// listing, in order, the entries whose box overlaps each cell.
function gridIndex(entries) {
    const index = new Map();
    for (const e of entries) {
        for (let x = Math.floor(e.minLng); x <= Math.floor(e.maxLng); x++) {
            for (let y = Math.floor(e.minLat); y <= Math.floor(e.maxLat); y++) {
                const key = `${x},${y}`;
                if (!index.has(key)) index.set(key, []);
                index.get(key).push(e);
            }
        }
    }
    return index;
}

// Boundary files are several MB, so unlike fetchSiteJson they aren't kept in
// the isolate between syncs; Cloudflare's cache still saves the download.
async function fetchBoundaryFile(path) {
    const res = await fetch(`${SITE_URL}/${path}`, { cf: { cacheTtl: 3600, cacheEverything: true } });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    return res.json();
}

// Reads a hunter's blob and picks the activities it still has to process.
async function pendingFor(env, kvKey, slim, { sort = true } = {}) {
    const stored = await env.STRAVA_DATA.get(kvKey, 'json');
    const processed = new Set((stored?.processedIds || []).filter(Boolean));
    let pending = slim.filter(a => a.i && a.p && !processed.has(a.i));
    if (sort) pending.sort(byStartTime);
    const batch = pending.slice(0, HUNTER_DETECT_MAX);
    return { stored, batch, remaining: pending.length - batch.length };
}

function detectResult(batch, added, remaining) {
    return { processed: batch.length, added, ...(remaining > 0 ? { remaining } : {}) };
}

// ── County / Park / State Park / Metro ──

const POLYGON_HUNTERS = [
    { name: 'county',     kv: COUNTIES_KEY,     file: 'data/counties-us.json',     ids: 'fips', idOf: p => p.GEOID },
    // fixes: outlines corrected by hand (PARK_BOUNDARY_FIXES in js/strava.js,
    // keep both equal), re-checked once against activities already scanned.
    { name: 'park',       kv: PARKS_KEY,        file: 'data/federal-lands.geojson', ids: 'ids',  idOf: p => p.id,
        fixes: ['nps-gateway-arch-national-park'] },
    { name: 'state_park', kv: STATE_PARKS_KEY,  file: 'data/state-parks.geojson',  ids: 'ids',  idOf: p => p.id },
    { name: 'metro',      kv: METRO_HUNTER_KEY, file: 'data/metro-areas.geojson',  ids: 'ids',  idOf: p => p.id },
];

// preprocessCounties / preprocessParks / preprocessMetros + computeFeatureBbox:
// each feature's outer rings (pointInFeature ignores holes) and a box over
// every ring.
function polygonEntries(geojson, idOf) {
    const entries = [];
    for (const feature of geojson.features || []) {
        const geom = feature.geometry;
        if (!geom) continue;
        const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
        const id = idOf(feature.properties || {});
        if (!id || !polys.length) continue;
        const box = emptyBox();
        for (const poly of polys) for (const ring of poly) ringBox(flatRing(ring), box);
        entries.push({ id, outer: polys.map(poly => flatRing(poly[0])), ...box });
    }
    return entries;
}

async function detectPolygonHunter(env, hunter, slim, cache) {
    const { stored, batch, remaining } = await pendingFor(env, hunter.kv, slim);
    const visited = new Set((stored?.[hunter.ids] || []).filter(Boolean));
    // Visits without first-visit history are rebuilt by the page's one-time
    // backfill, which only runs while the history is empty: leave them to it.
    if (visited.size && !Object.keys(stored?.discoveries || {}).length) return { skipped: 'awaiting page backfill' };
    const done = new Set(stored?.rechecked || []);
    const recheck = stored ? (hunter.fixes || []).filter(id => !done.has(id)) : [];
    if (!batch.length && !recheck.length) return { processed: 0, added: 0 };

    const entries = polygonEntries(await fetchBoundaryFile(hunter.file), hunter.idOf);
    const found = new Map();   // id → { actId, actName, date }
    const scan = (acts, index) => {
        for (const act of acts) {
            const pts = routePoints(act, cache);
            for (let k = 0; k < pts.length; k += 6) {   // every 3rd point
                const lat = pts[k], lng = pts[k + 1];
                const candidates = index.get(`${Math.floor(lng)},${Math.floor(lat)}`);
                if (!candidates) continue;
                for (const f of candidates) {
                    if (visited.has(f.id) || found.has(f.id)) continue;
                    if (lng < f.minLng || lng > f.maxLng || lat < f.minLat || lat > f.maxLat) continue;
                    if (f.outer.some(ring => pointInFlatRing(lat, lng, ring))) {
                        found.set(f.id, { actId: act.i, actName: act.n || 'Untitled', date: act.d || '' });
                    }
                }
            }
        }
    };
    if (recheck.length) {
        // Activities scanned before an outline was corrected, oldest first.
        const scanned = new Set((stored.processedIds || []).filter(Boolean));
        scan(slim.filter(a => a.i && a.p && scanned.has(a.i)).sort(byStartTime),
            gridIndex(entries.filter(f => recheck.includes(f.id))));
    }
    scan(batch, gridIndex(entries));

    const latest = await env.STRAVA_DATA.get(hunter.kv, 'json');
    if (stored && !latest) return { skipped: 'reset during detection' };
    const ids = new Set((latest?.[hunter.ids] || []).filter(Boolean));
    const processedIds = new Set((latest?.processedIds || []).filter(Boolean));
    const discoveries = { ...(latest?.discoveries || {}) };
    for (const [id, d] of found) {
        ids.add(id);
        if (!discoveries[id]) discoveries[id] = d;
    }
    for (const a of batch) processedIds.add(a.i);
    const order = latest ? latest.order : discoveryOrderStamp(slim);
    const rechecked = [...new Set([...(latest?.rechecked || []), ...recheck])];
    await env.STRAVA_DATA.put(hunter.kv, JSON.stringify({
        ...(latest || {}),
        [hunter.ids]: [...ids],
        processedIds: [...processedIds],
        discoveries,
        ...(order !== undefined ? { order } : {}),
        ...(rechecked.length ? { rechecked } : {}),
    }));
    return detectResult(batch, found.size, remaining);
}

// ── Tiles ──

const TILE_ZOOM = 14;
const TILE_SAMPLE_M = 200;

function tileKeyOf(lat, lng) {
    const n = Math.pow(2, TILE_ZOOM);
    const x = Math.floor((lng + 180) / 360 * n);
    const latRad = lat * Math.PI / 180;
    const y = Math.floor((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n);
    return `${x},${y}`;
}

function metresApart(lat1, lng1, lat2, lng2) {
    const dlat = (lat2 - lat1) * 111320;
    const dlng = (lng2 - lng1) * 111320 * Math.cos((lat1 + lat2) / 2 * Math.PI / 180);
    return Math.sqrt(dlat * dlat + dlng * dlng);
}

async function detectTiles(env, slim, cache) {
    // The page processes tiles in stored order; order can't change a tile set.
    const { stored, batch, remaining } = await pendingFor(env, TILES_KEY, slim, { sort: false });
    if (!batch.length) return { processed: 0, added: 0 };

    const found = new Set();
    for (const act of batch) {
        const pts = routePoints(act, cache);
        for (let k = 0; k < pts.length; k += 2) {
            const lat = pts[k], lng = pts[k + 1];
            found.add(tileKeyOf(lat, lng));
            if (k > 0) {   // addSegmentTiles: sample the segment every 200 m
                const lat1 = pts[k - 2], lng1 = pts[k - 1];
                const steps = Math.max(1, Math.ceil(metresApart(lat1, lng1, lat, lng) / TILE_SAMPLE_M));
                for (let s = 0; s <= steps; s++) {
                    const t = s / steps;
                    found.add(tileKeyOf(lat1 + (lat - lat1) * t, lng1 + (lng - lng1) * t));
                }
            }
        }
    }

    const latest = await env.STRAVA_DATA.get(TILES_KEY, 'json');
    if (stored && !latest) return { skipped: 'reset during detection' };
    const tiles = new Set((latest?.tiles || []).filter(Boolean));
    const before = tiles.size;
    for (const t of found) tiles.add(t);
    const processedIds = new Set((latest?.processedIds || []).filter(Boolean));
    for (const a of batch) processedIds.add(a.i);
    const tileList = [...tiles];
    await env.STRAVA_DATA.put(TILES_KEY, JSON.stringify({ ...(latest || {}), tiles: tileList, processedIds: [...processedIds] }));
    // The stats /summary shows, as the page's saveTilesToWorker sends them.
    await env.STRAVA_DATA.put(TILE_STATS_KEY, JSON.stringify(summarizeTiles(tileList)));
    return detectResult(batch, tiles.size - before, remaining);
}

// ── Ecoregions ──

const ECO_FILES = { topo: 'data/us-ecoregions.topojson', alaska: 'data/ak-ecoregions.geojson' };
const ECO_DETECT_VERSION = 2;    // ECO_DETECT_VERSION in js/strava.js
const ECO_CELL_PER_DEG = 1000;
const ECO_CELL_ROW = 720001;
const ECO_STEP_DEG = 0.002;
const ECO_MAX_GAP_DEG = 1;
const ECO_BOUNDS = [
    [24, -125.5, 50, -66.5],   // lower 48
    [51, -188, 72, -129.5],    // Alaska (western Aleutians as lng - 360)
];

// topojson.feature() (topojson-client 3.0.2) for the first object of a
// topology, polygons only, with each ring as a flat [lng, lat, …] array.
// Same arithmetic in the same order, so the coordinates match the page's.
function topojsonPolygons(topo) {
    const obj = topo.objects[Object.keys(topo.objects)[0]];
    const t = topo.transform;
    const kx = t ? t.scale[0] : 1, ky = t ? t.scale[1] : 1, dx = t ? t.translate[0] : 0, dy = t ? t.translate[1] : 0;
    // Each arc decoded once, as absolute coordinates.
    const arcs = topo.arcs.map(arc => {
        const out = new Float64Array(arc.length * 2);
        let x0 = 0, y0 = 0;
        for (let k = 0; k < arc.length; k++) {
            if (t) { out[2 * k] = (x0 += arc[k][0]) * kx + dx; out[2 * k + 1] = (y0 += arc[k][1]) * ky + dy; }
            else { out[2 * k] = arc[k][0]; out[2 * k + 1] = arc[k][1]; }
        }
        return out;
    });
    const ring = (arcIds) => {
        const pts = [];
        for (const i of arcIds) {
            if (pts.length) pts.length -= 2;              // drop the shared point
            const a = arcs[i < 0 ? ~i : i];
            const n = a.length / 2, start = pts.length;
            for (let k = 0; k < n; k++) pts.push(a[2 * k], a[2 * k + 1]);
            if (i < 0) {                                  // reverse the n points just added
                for (let lo = start, hi = pts.length - 2; lo < hi; lo += 2, hi -= 2) {
                    const x = pts[lo], y = pts[lo + 1];
                    pts[lo] = pts[hi]; pts[lo + 1] = pts[hi + 1];
                    pts[hi] = x; pts[hi + 1] = y;
                }
            }
        }
        if (pts.length < 4) pts.push(pts[0], pts[1]);     // line(): fewer than 2 points
        while (pts.length < 8) pts.push(pts[0], pts[1]);  // ring(): fewer than 4 points
        return Float64Array.from(pts);
    };
    return obj.geometries.map(g => ({
        properties: g.properties || {},
        polygons: g.type === 'Polygon' ? [g.arcs.map(ring)]
            : g.type === 'MultiPolygon' ? g.arcs.map(p => p.map(ring)) : null,
    }));
}

// initEcoregionMap's patch list: the TopoJSON features with a geometry, then
// the Alaska features, split into one entry per polygon (splitEcoPatches),
// each with its outer ring's box (preprocessEcoregions). The patch id is the
// index here, so the order must match the page's exactly.
function ecoPatches(topo, alaska) {
    const features = topojsonPolygons(topo).filter(f => f.polygons)
        .concat((alaska.features || []).filter(f => f.geometry).map(f => ({
            properties: f.properties || {},
            polygons: f.geometry.type === 'Polygon' ? [f.geometry.coordinates.map(flatRing)]
                : f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates.map(p => p.map(flatRing)) : [],
        })));
    const patches = [];
    for (const f of features) {
        for (const rings of f.polygons) {
            if (!rings.length) continue;
            patches.push({ patch: patches.length, code: f.properties.US_L4CODE, rings, ...ringBox(rings[0], emptyBox()) });
        }
    }
    return patches;
}

// ecoPolyContains: inside the outer ring and in none of the holes.
function ecoContains(p, lat, lng) {
    if (lng < p.minLng || lng > p.maxLng || lat < p.minLat || lat > p.maxLat) return false;
    if (!pointInFlatRing(lat, lng, p.rings[0])) return false;
    for (let k = 1; k < p.rings.length; k++) if (pointInFlatRing(lat, lng, p.rings[k])) return false;
    return true;
}

async function detectEcoregions(env, slim, cache) {
    const { stored, batch, remaining } = await pendingFor(env, ECOREGIONS_KEY, slim);
    if (!batch.length) return { processed: 0, added: 0 };

    const [topo, alaska] = await Promise.all([fetchBoundaryFile(ECO_FILES.topo), fetchBoundaryFile(ECO_FILES.alaska)]);
    const patches = ecoPatches(topo, alaska);
    const usable = (blob) => blob && blob.v === ECO_DETECT_VERSION && blob.patchCount === patches.length
        && !((Number(blob.order) || 0) < DISCOVERY_ORDER && slim.some(a => a.s));
    // Saved under another detection version or boundary set: the page discards
    // it and rescans everything when Ecoregion Hunter opens. Leave that to it.
    if (stored && !usable(stored)) return { skipped: 'awaiting page rescan' };

    const knownCodes = new Set(patches.map(p => p.code));
    const visited = new Set((stored?.codes || []).filter(c => knownCodes.has(c)));
    const patchFirst = new Set(Object.keys(stored?.patches || {}).map(Number));
    const index = gridIndex(patches);

    // Distinct ~100 m cells, each with the first (oldest) activity reaching it.
    const firstAct = new Map();
    const addCell = (lat, lng, ai) => {
        if (!ECO_BOUNDS.some(([s, w, n, e]) => lat >= s && lat <= n && lng >= w && lng <= e)) return;
        const key = (Math.round(lat * ECO_CELL_PER_DEG) + 90 * ECO_CELL_PER_DEG) * ECO_CELL_ROW
                  + (Math.round(lng * ECO_CELL_PER_DEG) + 360 * ECO_CELL_PER_DEG);
        if (!firstAct.has(key)) firstAct.set(key, ai);
    };
    for (let ai = 0; ai < batch.length; ai++) {
        const pts = routePoints(batch[ai], cache);
        let prevLat = null, prevLng = null;
        for (let k = 0; k < pts.length; k += 2) {
            const lat = pts[k], rawLng = pts[k + 1];
            const lng = rawLng > 170 ? rawLng - 360 : rawLng;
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

    const newCodes = new Map();     // code → discovery
    const newPatches = new Map();   // patch id → first activity id
    let last = null;
    for (const [key, ai] of firstAct) {
        const lat = (Math.floor(key / ECO_CELL_ROW) - 90 * ECO_CELL_PER_DEG) / ECO_CELL_PER_DEG;
        const lng = ((key % ECO_CELL_ROW) - 360 * ECO_CELL_PER_DEG) / ECO_CELL_PER_DEG;
        let hit = null;
        if (last && ecoContains(last, lat, lng)) {
            hit = last;
        } else {
            const candidates = index.get(`${Math.floor(lng)},${Math.floor(lat)}`);
            if (candidates) hit = candidates.find(p => ecoContains(p, lat, lng)) || null;
        }
        if (!hit) continue;
        last = hit;
        const act = batch[ai];
        if (!patchFirst.has(hit.patch) && !newPatches.has(hit.patch)) newPatches.set(hit.patch, act.i);
        if (visited.has(hit.code) || newCodes.has(hit.code)) continue;
        newCodes.set(hit.code, { actId: act.i, actName: act.n || 'Untitled', date: act.d || '' });
    }

    const latest = await env.STRAVA_DATA.get(ECOREGIONS_KEY, 'json');
    if (stored && !latest) return { skipped: 'reset during detection' };
    if (latest && !usable(latest)) return { skipped: 'rescanned during detection' };
    const codes = new Set((latest?.codes || []).filter(c => knownCodes.has(c)));
    const discoveries = { ...(latest?.discoveries || {}) };
    for (const [code, d] of newCodes) {
        codes.add(code);
        if (!discoveries[code]) discoveries[code] = d;
    }
    const patchMap = { ...(latest?.patches || {}) };
    for (const [id, actId] of newPatches) if (patchMap[id] === undefined) patchMap[id] = actId;
    const processedIds = new Set((latest?.processedIds || []).filter(Boolean));
    for (const a of batch) processedIds.add(a.i);
    await env.STRAVA_DATA.put(ECOREGIONS_KEY, JSON.stringify({
        ...(latest || {}),
        v: ECO_DETECT_VERSION,
        patchCount: patches.length,
        patches: patchMap,
        codes: [...codes],
        processedIds: [...processedIds],
        discoveries,
        order: latest ? latest.order : discoveryOrderStamp(slim),
    }));
    return { ...detectResult(batch, newCodes.size, remaining), patches: newPatches.size };
}

// Runs every hunter in turn, one boundary file set in memory at a time.
// Returns { county: { processed, added, remaining? }, … }, or { error } /
// { skipped } per hunter.
async function detectHuntersAfterSync(env, slim) {
    const cache = new Map();   // activity id → decoded route, shared by the hunters
    const jobs = [
        ...POLYGON_HUNTERS.map(h => [h.name, () => detectPolygonHunter(env, h, slim, cache)]),
        ['tile', () => detectTiles(env, slim, cache)],
        ['ecoregion', () => detectEcoregions(env, slim, cache)],
    ];
    const results = {};
    for (const [name, run] of jobs) {
        try {
            results[name] = await run();
        } catch (e) {
            console.log(`${name} detection failed: ${e.message}`);
            results[name] = { error: e.message };
        }
    }
    // The homepage feed: note newly checked list items, replay the tile records.
    await refreshAchievementsAfter(env, 'sync', slim);
    return results;
}

// ── Start-place geocoding after sync ──
//
// The page names each activity's start cell (gridKey: lat/lng to 2 decimals)
// with Nominatim at 1.1 s per cell, which only runs while the page is open, so
// a new account waits days of visits for its older trips. After each sync the
// worker looks up up to GEOCODE_MAX_PER_SYNC cells the page hasn't: cells with
// no country first, then ones missing their region, then the ones the page
// placed provisionally from region boundaries (`b`, which can be off on a
// border). Results are merged into the latest stored cache, since a page may
// have saved meanwhile.
//
// Mirrors geocodeKey / needsSubdivision / isoSubdivision / cityAsSubdivision /
// cleanSubdivision in js/strava.js (change both).

const GEOCODE_MAX_PER_SYNC = 40;   // well under the Workers subrequest cap
const GEOCODE_GAP_MS = 1500;       // Nominatim allows 1 request a second
const GEOCODE_RETRY_MS = 30 * 86400 * 1000;   // a cell Nominatim can't place (open sea) waits this long

// SUBDIVISION_CONFIG names in js/strava.js: countries whose cells need a region.
const SUBDIVISION_COUNTRIES = new Set([
    'United States', 'United States of America', 'United States of America (the)',
    'Canada', 'Australia', 'Mexico', 'China', 'Hong Kong', 'Macau', 'Macao', 'Spain', 'Italy',
]);
const CHINA_NAMES = new Set(['China', 'Hong Kong', 'Macau', 'Macao']);

const GEO_REGION_BY_ISO = {
    'CN-BJ': 'Beijing', 'CN-SH': 'Shanghai', 'CN-TJ': 'Tianjin', 'CN-CQ': 'Chongqing',
    'CN-HK': 'Hong Kong', 'CN-MO': 'Macau', hk: 'Hong Kong', mo: 'Macau',
};

function geoGridKey(latlng) {
    return `${latlng[0].toFixed(2)},${latlng[1].toFixed(2)}`;
}

function geoNeedsSubdivision(v) {
    if (!SUBDIVISION_COUNTRIES.has(v.c)) return false;
    if (!v.s) return true;
    return CHINA_NAMES.has(v.c) && / (District|County)$/.test(v.s);
}

// 0 = no country yet, 1 = no region yet, 2 = placed from boundaries, null = done.
function geoCellPriority(v) {
    if (!v || !v.c || v.c === 'Unknown') return 0;
    if (geoNeedsSubdivision(v)) return 1;
    if (v.b) return 2;
    return null;
}

function geoSubdivision(addr) {
    const iso = GEO_REGION_BY_ISO[addr['ISO3166-2-lvl4']] || GEO_REGION_BY_ISO[addr['ISO3166-2-lvl3']]
        || GEO_REGION_BY_ISO[addr.country_code];
    const city = addr['ISO3166-2-lvl4'] ? (addr.city || addr.municipality || addr.county || '') : '';
    const raw = iso || addr.state || addr.territory || addr.province || city;
    return raw
        ? raw.replace(/ Province$/, '').replace(/ Autonomous Region$/, '').replace(/ Municipality$/, '')
            .replace(/ Special Administrative Region$/, '').trim()
        : '';
}

// One Nominatim lookup: { c, s }, or null when Nominatim refused (stop for
// now) — a cell it can't place comes back as country 'Unknown'.
async function geocodeCell(lat, lng) {
    const res = await fetch(
        `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&accept-language=en`,
        { headers: { 'User-Agent': 'j-guyy.github.io strava-worker', Referer: `${SITE_URL}/` } },
    );
    if (!res.ok) {
        console.log(`Nominatim HTTP ${res.status} for ${lat},${lng}`);
        return null;
    }
    const addr = (await res.json()).address || {};
    return { c: addr.country || 'Unknown', s: geoSubdivision(addr) };
}

// A page's /geo/save sends its whole cache, which can predate cells the worker
// looked up after a sync: keep a stored cell wherever the saved one is less
// complete (none < no region < placed from boundaries < geocoded).
const geoRank = v => { const p = geoCellPriority(v); return p === null ? 3 : p; };
function mergeGeo(stored, incoming) {
    const merged = { ...(stored || {}) };
    for (const [key, v] of Object.entries(incoming || {})) {
        if (geoRank(v) >= geoRank(merged[key])) merged[key] = v;
    }
    return merged;
}

// Never fails the sync it follows.
async function geocodeAfterSync(env, slim) {
    try {
        console.log(`geocoding after sync: ${JSON.stringify(await geocodeCellsAfterSync(env, slim))}`);
    } catch (e) {
        console.log(`geocoding after sync failed: ${e.message}`);
    }
}

async function geocodeCellsAfterSync(env, slim) {
    const stored = (await env.STRAVA_DATA.get(GEO_KEY, 'json')) || {};
    const todo = [];
    const seen = new Set();
    for (const a of slim) {
        if (!Array.isArray(a.l) || a.l.length < 2) continue;
        const key = geoGridKey(a.l);
        if (seen.has(key)) continue;
        seen.add(key);
        const v = stored[key];
        if (v?.t && Date.now() - v.t < GEOCODE_RETRY_MS) continue;   // Nominatim had nothing lately
        const priority = geoCellPriority(v);
        if (priority !== null) todo.push({ key, priority });
    }
    if (!todo.length) return { looked: 0, resolved: 0, remaining: 0 };
    todo.sort((x, y) => x.priority - y.priority);   // stable: newest activity first within a tier

    const found = {};
    let looked = 0;
    for (const { key } of todo.slice(0, GEOCODE_MAX_PER_SYNC)) {
        if (looked) await new Promise(r => setTimeout(r, GEOCODE_GAP_MS));
        const [lat, lng] = key.split(',').map(Number);
        let result;
        try { result = await geocodeCell(lat, lng); }
        catch (e) { console.log(`Nominatim error for ${key}: ${e.message}`); result = null; }
        looked++;
        if (!result) break;
        // Remember a miss so it doesn't take a place in every night's batch.
        found[key] = result.c === 'Unknown' ? { c: 'Unknown', s: '', t: Date.now() } : result;
    }

    const resolved = Object.values(found).filter(v => v.c !== 'Unknown').length;
    if (Object.keys(found).length) {
        const latest = (await env.STRAVA_DATA.get(GEO_KEY, 'json')) || {};
        for (const [key, v] of Object.entries(found)) {
            // Keep a cell the page geocoded meanwhile.
            if (geoCellPriority(latest[key]) === null) continue;
            latest[key] = v;
        }
        await env.STRAVA_DATA.put(GEO_KEY, JSON.stringify(latest));
    }
    return { looked, resolved, remaining: todo.length - looked };
}

// Activities without GPS (treadmill runs, trainer rides, pool swims, weight
// training) never reach the hunters, but the app's Weekly Goals count their
// time, distance and climbing, so the sync keeps a small list of them beside
// `slim`: the same fields minus the start point and route.
function indoorActivities(activities) {
    return activities
        .filter(a => a.start_latlng?.length !== 2)
        .map(a => ({
            t: a.sport_type || a.type || 'Other',
            n: a.name || '',
            d: a.start_date_local?.slice(0, 10) || '',
            s: Math.floor(Date.parse(a.start_date) / 1000) || 0,
            i: a.id,
            e: a.total_elevation_gain ?? 0,
            m: a.moving_time ?? 0,
            di: Math.round(a.distance ?? 0),
        }));
}

function slimActivities(activities) {
    return activities
        .filter(a => a.start_latlng?.length === 2)
        .map(a => ({
            l: a.start_latlng,
            t: a.sport_type || a.type || 'Other',
            p: a.map?.summary_polyline || '',
            n: a.name || '',
            d: a.start_date_local?.slice(0, 10) || '',
            // Start time (epoch s): orders same-day activities, so a hunter's
            // first visit is the earliest activity that day, not the latest.
            s: Math.floor(Date.parse(a.start_date) / 1000) || 0,
            i: a.id,
            e: a.total_elevation_gain ?? 0,
            m: a.moving_time ?? 0,   // seconds; feeds the dashboard's hours view
            di: Math.round(a.distance ?? 0),   // metres; read by the MCP tools
            // Average / max heart rate (bpm), only on activities recorded with
            // a heart rate monitor. Time in each zone comes from /hr/all.
            ...(a.has_heartrate && a.average_heartrate
                ? { hr: Math.round(a.average_heartrate), hm: Math.round(a.max_heartrate || 0) }
                : {}),
        }));
}

// ── Heart rate zones ─────────────────────────────────────────────────────────
//
// Time in each heart rate zone needs the activity's heart rate stream, one
// Strava call per activity. Strava's read limit (about 100 per 15 min, 1,000 a
// day) is shared with the nightly sync and every invited user's sync, so the
// history fills in slowly: a quarter-hourly cron (HR_CRON, also listed in
// wrangler.toml) fetches up to HR_MAX_PER_RUN streams, newest activity first,
// and stops early once Strava's rate-limit headers say a share of the window
// is used up. New activities are picked up within 15 minutes of a sync.
//
// Each activity is stored as a histogram, not zone totals, so the Dashboard
// can apply any zone limits (Strava's, or its own from max HR) without
// refetching: seconds per HR_BIN bpm bin from HR_BASE bpm up.
//   strava_hr: { v, h: { <id>: [firstBin, sec, sec, …] | 0 (no stream) },
//                zones: [{min, max}, …] | null, zonesAt }
const HR_CRON = '7,22,37,52 * * * *';
const HR_BIN = 5;
const HR_BASE = 40;
const HR_MAX_PER_RUN = 40;          // under the Workers 50-subrequest cap
const HR_SHARE_15MIN = 0.5;         // leave half of each 15-min window to syncs
const HR_SHARE_DAY = 0.6;
const HR_GAP_CAP_S = 30;            // a longer gap between samples is a pause
const HR_ZONES_TTL_MS = 7 * 24 * 3600 * 1000;

async function handleHrAll(env) {
    const [stored, acts] = await Promise.all([
        env.STRAVA_DATA.get(HR_KEY, 'json'),
        env.STRAVA_DATA.get(ACTIVITIES_KEY, 'json'),
    ]);
    const h = stored?.h || {};
    const withHr = (acts?.slim || []).filter(a => a.hr);
    const pending = withHr.filter(a => !(a.i in h)).length;
    return json({
        bin: HR_BIN, base: HR_BASE,
        zones: stored?.zones || null,
        withHr: withHr.length, pending,
        h,
    }, 200, { 'Cache-Control': 'public, max-age=300' });
}

// Seconds per bin from Strava's heartrate + time streams.
function hrHistogram(hrData, timeData) {
    const bins = [];
    for (let k = 0; k < hrData.length; k++) {
        const bpm = hrData[k];
        if (!bpm) continue;
        const dt = k + 1 < timeData.length ? timeData[k + 1] - timeData[k] : 1;
        if (!(dt > 0)) continue;
        const b = Math.max(0, Math.floor((bpm - HR_BASE) / HR_BIN));
        bins[b] = (bins[b] || 0) + Math.min(dt, HR_GAP_CAP_S);
    }
    let first = bins.findIndex(v => v);
    if (first < 0) return 0;
    const out = [first];
    for (let b = first; b < bins.length; b++) out.push(bins[b] || 0);
    return out;
}

// "used15,usedDay" vs "limit15,limitDay" from a Strava response: true when
// the backfill should leave the rest of the window to the syncs.
function hrNearLimit(res) {
    const usage = (res.headers.get('X-ReadRateLimit-Usage') || res.headers.get('X-RateLimit-Usage') || '').split(',').map(Number);
    const limit = (res.headers.get('X-ReadRateLimit-Limit') || res.headers.get('X-RateLimit-Limit') || '').split(',').map(Number);
    if (usage.length < 2 || limit.length < 2 || !limit[0] || !limit[1]) return false;
    return usage[0] >= limit[0] * HR_SHARE_15MIN || usage[1] >= limit[1] * HR_SHARE_DAY;
}

export async function backfillHeartRate(env) {
    const acts = await env.STRAVA_DATA.get(ACTIVITIES_KEY, 'json');
    const slim = acts?.slim || [];
    const stored = (await env.STRAVA_DATA.get(HR_KEY, 'json')) || { v: 1, h: {}, zones: null, zonesAt: 0 };
    const h = stored.h || (stored.h = {});
    const pending = slim.filter(a => a.hr && a.i && !(a.i in h)).sort((a, b) => (b.s || 0) - (a.s || 0));
    const zonesStale = !stored.zonesAt || Date.now() - stored.zonesAt > HR_ZONES_TTL_MS;
    if (!pending.length && !zonesStale) return { fetched: 0, pending: 0 };

    const token = await getAccessToken(env);
    const auth = { headers: { Authorization: `Bearer ${token}` } };
    let changed = false, fetched = 0, stop = null;

    // The athlete's own zone limits (needs the profile:read_all scope; without
    // it the Dashboard falls back to zones from max HR).
    if (zonesStale) {
        stored.zonesAt = Date.now();
        changed = true;
        try {
            const res = await fetch('https://www.strava.com/api/v3/athlete/zones', auth);
            if (res.ok) {
                const z = (await res.json())?.heart_rate?.zones;
                if (Array.isArray(z) && z.length >= 3) stored.zones = z.map(({ min, max }) => ({ min, max }));
            }
            if (res.status === 429 || hrNearLimit(res)) stop = 'rate limit';
        } catch (e) { console.log(`hr zones: ${e.message}`); }
    }

    for (const a of pending.slice(0, stop ? 0 : HR_MAX_PER_RUN)) {
        const res = await fetch(`https://www.strava.com/api/v3/activities/${a.i}/streams?keys=heartrate,time&key_by_type=true`, auth);
        if (res.status === 429) { stop = 'rate limited'; break; }
        if (res.ok) {
            const st = await res.json();
            const hr = st?.heartrate?.data, time = st?.time?.data;
            h[a.i] = Array.isArray(hr) && Array.isArray(time) ? hrHistogram(hr, time) : 0;
        } else if (res.status === 404) {
            h[a.i] = 0;
        } else {
            stop = `HTTP ${res.status}`;
            break;
        }
        fetched++;
        changed = true;
        if (hrNearLimit(res)) { stop = 'rate limit'; break; }
    }

    if (changed) {
        // Drop activities deleted on Strava.
        const ids = new Set(slim.map(a => String(a.i)));
        for (const id of Object.keys(h)) if (!ids.has(id)) delete h[id];
        await env.STRAVA_DATA.put(HR_KEY, JSON.stringify(stored));
    }
    return { fetched, pending: pending.length - fetched, stop };
}

// Outdoor ride types whose high point (elev_high) we backfill for the Pass
// Hunter leaderboards. Mirrors PASS_ACTIVITY_TYPES on the client; VirtualRide
// is excluded since indoor rides have no real-world altitude.
const RIDE_TYPES = new Set(['Ride', 'GravelRide', 'EBikeRide', 'MountainBikeRide', 'Handcycle', 'Velomobile']);

// How many ride detail calls to make per backfill request. Kept well under the
// Workers subrequest cap (one Strava fetch each) and small enough that the
// client can pace calls to respect Strava's rate limit.
const ELEV_BACKFILL_BATCH = 20;

// The bulk activity list omits elev_high, so we fetch it per ride from the
// detail endpoint. Each slim ride gains an `eh` field: a number (high point in
// metres), or null once fetched with no elevation data — null is never retried.
// Rides with `eh === undefined` are still pending. Processes one batch per call
// and persists to KV so progress survives reloads; the client loops until done.
async function handleBackfillElev(env) {
    const stored = await env.STRAVA_DATA.get(ACTIVITIES_KEY, 'json');
    if (!stored || !Array.isArray(stored.slim)) {
        return json({ processed: 0, remaining: 0, rateLimited: false, updated: [] });
    }

    // Highest elevation-gain rides first: they're the ones most likely to top the
    // high-point leaderboard, so the visible top-25 stabilizes within a couple of
    // batches even when a full backfill of every ride would take many windows.
    const pending = stored.slim
        .filter(a => RIDE_TYPES.has(a.t) && a.i && a.eh === undefined)
        .sort((a, b) => (b.e || 0) - (a.e || 0));
    if (!pending.length) {
        return json({ processed: 0, remaining: 0, rateLimited: false, updated: [] });
    }

    const token = await getAccessToken(env);
    const byId = new Map(stored.slim.map(a => [a.i, a]));
    const batch = pending.slice(0, ELEV_BACKFILL_BATCH);
    const updated = [];
    let rateLimited = false;

    for (const ride of batch) {
        const res = await fetch(`https://www.strava.com/api/v3/activities/${ride.i}?include_all_efforts=false`, {
            headers: { Authorization: `Bearer ${token}` },
        });
        if (res.status === 429) { rateLimited = true; break; }

        // On any other failure (404/403/etc.) mark the ride as attempted (null)
        // so a permanently-unfetchable activity can't wedge the backfill loop.
        let eh = null;
        if (res.ok) {
            const detail = await res.json();
            if (typeof detail.elev_high === 'number') eh = detail.elev_high;
        }
        const slim = byId.get(ride.i);
        if (slim) { slim.eh = eh; updated.push({ i: ride.i, eh }); }
    }

    if (updated.length) {
        await env.STRAVA_DATA.put(ACTIVITIES_KEY, JSON.stringify(stored));
    }

    return json({
        processed: updated.length,
        remaining: pending.length - updated.length,
        rateLimited,
        updated,
    });
}

// ── Music — YouTube Music song leaderboard (D1) ──────────────────────────────
//
// Plays live in the MUSIC_DB D1 database (SQLite). The tables are created (and
// migrated) on first use, so a fresh, empty database bound as MUSIC_DB is all
// the setup needed. Plays come from two sources:
//   * 'sync'    — the daily sync (scripts/ytmusic/sync_history.py). get_history()
//                 has no timestamps, so the script finds new plays by diffing
//                 against the previous snapshot; the worker only stores them.
//                 played_at is NULL; synced_at is when the play was detected.
//   * 'takeout' — a one-off Google Takeout backfill (POST /music/import), with
//                 each play's real timestamp in played_at.
//
//   songs(video_id PK, title, artists, album, duration_seconds, first_seen, last_seen)
//   plays(id, video_id, played_label, played_date, synced_at, played_at, source)
//   sync_state(key PK, value)  — 'snapshot' (JSON videoId list), 'last_sync',
//                                'baseline_sync' (the first sync's synced_at),
//                                'takeout_import' (JSON summary of the last import)

const MUSIC_SCHEMA = [
    `CREATE TABLE IF NOT EXISTS songs (
        video_id TEXT PRIMARY KEY, title TEXT NOT NULL, artists TEXT NOT NULL, album TEXT,
        duration_seconds INTEGER, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS plays (
        id INTEGER PRIMARY KEY AUTOINCREMENT, video_id TEXT NOT NULL REFERENCES songs(video_id),
        played_label TEXT, played_date TEXT, synced_at TEXT NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS plays_video_id ON plays(video_id)`,
    `CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
];

// Columns added after the first release; musicDb() adds whichever are missing.
const MUSIC_PLAYS_COLUMNS = { played_at: 'TEXT', source: "TEXT NOT NULL DEFAULT 'sync'" };

// Rows per json_each() statement in /music/import, keeping each bound JSON
// string well under D1's 2 MB value limit.
const MUSIC_IMPORT_CHUNK = 2000;

// D1 caps a statement at 100 bound parameters, so multi-row inserts are chunked.
const D1_MAX_PARAMS = 100;

let musicSchemaReady = false;

function isMusicWriter(request, env) {
    const token = request.headers.get('X-Music-Token');
    return secretMatches(token, env.MUSIC_SYNC_TOKEN) || isAdmin(request, env);
}

async function musicDb(env) {
    if (!env.MUSIC_DB) throw new Error('MUSIC_DB (D1) binding is not configured');
    if (!musicSchemaReady) {
        const db = env.MUSIC_DB;
        await db.batch(MUSIC_SCHEMA.map(sql => db.prepare(sql)));
        const { results } = await db.prepare('PRAGMA table_info(plays)').all();
        const have = new Set(results.map(c => c.name));
        const missing = Object.entries(MUSIC_PLAYS_COLUMNS).filter(([name]) => !have.has(name));
        if (missing.length) {
            await db.batch(missing.map(([name, type]) => db.prepare(`ALTER TABLE plays ADD COLUMN ${name} ${type}`)));
        }
        musicSchemaReady = true;
    }
    return env.MUSIC_DB;
}

async function musicState(db) {
    const { results } = await db.prepare('SELECT key, value FROM sync_state').all();
    const state = Object.fromEntries(results.map(r => [r.key, r.value]));
    return {
        snapshot: state.snapshot ? JSON.parse(state.snapshot) : [],
        last_sync: state.last_sync || null,
        baseline_sync: state.baseline_sync || null,
        takeout_import: state.takeout_import ? JSON.parse(state.takeout_import) : null,
    };
}

async function handleMusicLeaderboard(url, env) {
    const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 100, 1), 500);
    return json(await musicLeaderboard(env, limit), 200, { 'Cache-Control': 'public, max-age=300' });
}

async function musicLeaderboard(env, limit) {
    const db = await musicDb(env);
    const [board, totals, lastSync] = await db.batch([
        db.prepare(`
            SELECT s.title, s.artists, COUNT(*) AS plays,
                   MAX(COALESCE(substr(p.played_at, 1, 10), p.played_date, substr(p.synced_at, 1, 10))) AS last_played,
                   MAX(COALESCE(p.played_at, p.synced_at)) AS last_ts
            FROM plays p JOIN songs s ON s.video_id = p.video_id
            GROUP BY p.video_id
            ORDER BY plays DESC, last_ts DESC, s.title
            LIMIT ?`).bind(limit),
        db.prepare('SELECT COUNT(*) AS plays, COUNT(DISTINCT video_id) AS songs FROM plays'),
        db.prepare("SELECT value FROM sync_state WHERE key = 'last_sync'"),
    ]);
    return {
        songs: board.results.map(({ last_ts, ...song }) => song),
        total_plays: totals.results[0].plays,
        total_songs: totals.results[0].songs,
        last_sync: lastSync.results[0]?.value || null,
    };
}

async function handleMusicState(env) {
    return json(await musicState(await musicDb(env)));
}

// Body: { expected_last_sync, synced_at, snapshot: [videoId],
//         songs: [{ video_id, title, artists, album, duration_seconds }],
//         plays: [{ video_id, played_label, played_date }]  (oldest first) }
// expected_last_sync must match the stored last_sync (null on the first run),
// so a sync computed against a stale snapshot is refused instead of
// double-counting. Everything is written in one batch, which D1 runs as a
// single transaction.
async function handleMusicPlays(request, env) {
    const db = await musicDb(env);
    const body = await request.json();
    const { synced_at, snapshot, songs = [], plays = [] } = body;
    if (!synced_at || !Array.isArray(snapshot) || !Array.isArray(songs) || !Array.isArray(plays)) {
        return json({ error: 'Expected synced_at, snapshot, songs and plays' }, 400);
    }
    const known = new Set(songs.map(s => s.video_id));
    if (plays.some(p => !known.has(p.video_id))) {
        return json({ error: 'Every play must reference a song in songs' }, 400);
    }

    const state = await musicState(db);
    if ((body.expected_last_sync ?? null) !== state.last_sync) {
        return json({ error: 'Stale snapshot', last_sync: state.last_sync }, 409);
    }

    const stmts = [];
    for (const chunk of chunked(songs, Math.floor(D1_MAX_PARAMS / 7))) {
        stmts.push(db.prepare(`
            INSERT INTO songs (video_id, title, artists, album, duration_seconds, first_seen, last_seen)
            VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}
            ON CONFLICT(video_id) DO UPDATE SET
                title = excluded.title,
                artists = excluded.artists,
                album = COALESCE(excluded.album, songs.album),
                duration_seconds = COALESCE(excluded.duration_seconds, songs.duration_seconds),
                last_seen = excluded.last_seen`)
            .bind(...chunk.flatMap(s => [s.video_id, s.title || '(unknown)', s.artists || '(unknown)',
                                         s.album ?? null, s.duration_seconds ?? null, synced_at, synced_at])));
    }
    for (const chunk of chunked(plays, Math.floor(D1_MAX_PARAMS / 4))) {
        stmts.push(db.prepare(`
            INSERT INTO plays (video_id, played_label, played_date, synced_at, source)
            VALUES ${chunk.map(() => "(?, ?, ?, ?, 'sync')").join(', ')}`)
            .bind(...chunk.flatMap(p => [p.video_id, p.played_label ?? null, p.played_date ?? null, synced_at])));
    }
    stmts.push(db.prepare(`
        INSERT INTO sync_state (key, value) VALUES ('snapshot', ?), ('last_sync', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .bind(JSON.stringify(snapshot), synced_at));
    if (state.last_sync === null) {
        // The first sync can't diff against anything, so it records every song
        // in the history once. /music/import replaces it with real counts.
        stmts.push(db.prepare("INSERT OR IGNORE INTO sync_state (key, value) VALUES ('baseline_sync', ?)")
            .bind(synced_at));
    }
    await db.batch(stmts);

    return json({ ok: true, songs: songs.length, plays: plays.length });
}

// Body: { plays: [[video_id, title, artist, played_at], ...] }, played_at an
// ISO-8601 UTC timestamp — the YouTube Music entries of a Takeout
// watch-history.json, parsed in the browser by js/music.js.
//
// Replaces, in one transaction, the sync plays the export makes redundant:
//   * the baseline sync (every song once — a placeholder, not real counts);
//   * every sync up to `cutoff`, the last sync at or before the export's newest
//     play. Takeout plays after `cutoff` are dropped instead: the next sync
//     after `cutoff` already counted them, by diffing against that snapshot.
// Previously imported Takeout plays are replaced too, so importing a newer
// export later is safe.
async function handleMusicImport(request, env) {
    const db = await musicDb(env);
    const { plays } = await request.json();
    const valid = Array.isArray(plays) && plays.length > 0 && plays.every(p =>
        Array.isArray(p) && p.length === 4 && p.every(v => typeof v === 'string' && v)
        && !Number.isNaN(Date.parse(p[3])));
    if (!valid) return json({ error: 'Expected plays: [[video_id, title, artist, played_at], ...]' }, 400);

    const rows = plays
        .map(([vid, title, artist, at]) => [vid, title, artist, new Date(at).toISOString()])
        .sort((a, b) => a[3].localeCompare(b[3]));  // ascending, so play ids follow time
    const newest = rows[rows.length - 1][3];

    const state = await musicState(db);
    const { results: syncs } = await db.prepare(
        "SELECT DISTINCT synced_at FROM plays WHERE source = 'sync' ORDER BY synced_at").all();
    const syncTimes = syncs.map(r => r.synced_at);
    // Older databases predate 'baseline_sync'; before any import their first
    // sync is the baseline.
    const baseline = state.baseline_sync || (state.takeout_import ? null : syncTimes[0] || null);
    const cutoffSync = syncTimes.filter(t => Date.parse(t) <= Date.parse(newest)).pop() || null;
    const cutoff = cutoffSync ? new Date(cutoffSync).toISOString() : null;
    const kept = cutoff ? rows.filter(r => r[3] <= cutoff) : rows;

    const stmts = [
        db.prepare("DELETE FROM plays WHERE source = 'takeout'"),
        db.prepare("DELETE FROM plays WHERE source = 'sync' AND (synced_at = ?1 OR synced_at <= ?2)")
            .bind(baseline, cutoffSync),
    ];
    const importedAt = new Date().toISOString();
    for (const chunk of chunked(kept, MUSIC_IMPORT_CHUNK)) {
        const data = JSON.stringify(chunk);
        // WHERE true: SQLite needs it to parse an upsert whose source is a SELECT.
        stmts.push(db.prepare(`
            INSERT INTO songs (video_id, title, artists, first_seen, last_seen)
            SELECT value->>0, value->>1, value->>2, value->>3, value->>3 FROM json_each(?) WHERE true
            ON CONFLICT(video_id) DO UPDATE SET
                first_seen = MIN(songs.first_seen, excluded.first_seen),
                last_seen = MAX(songs.last_seen, excluded.last_seen)`).bind(data));
        stmts.push(db.prepare(`
            INSERT INTO plays (video_id, played_date, played_at, synced_at, source)
            SELECT value->>0, substr(value->>3, 1, 10), value->>3, ?, 'takeout' FROM json_each(?)`)
            .bind(importedAt, data));
    }
    const summary = {
        imported_at: importedAt, plays: kept.length, dropped_after_cutoff: rows.length - kept.length,
        oldest: rows[0][3], newest, cutoff,
    };
    stmts.push(db.prepare(`
        INSERT INTO sync_state (key, value) VALUES ('takeout_import', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify(summary)));

    const results = await db.batch(stmts);
    return json({ ok: true, ...summary, removed_sync_plays: results[1].meta.changes });
}

function chunked(arr, size) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
}

// ── MCP server (/mcp) ────────────────────────────────────────────────────────
//
// A Model Context Protocol server over the data above, so an AI assistant
// (a claude.ai custom connector, Claude Code, …) can answer questions about
// the activities, hunters, peak lists and travel tracking. It speaks the
// Streamable HTTP transport in its stateless form: each POST carries one
// JSON-RPC message (or a batch) and gets plain JSON back. There are no
// sessions and no server-sent events, so a GET answers 405. It is written by
// hand rather than with the MCP SDK so the worker stays one dependency-free
// file. Every tool is read-only and public, like the GET endpoints it mirrors.
//
// The hunters store ids only. data/hunter-names.json (scripts/
// build-hunter-names.py) maps them to names; it and the peak list files are
// fetched from the site and cached. Adding a tool: append it to MCP_TOOLS.

const SITE_URL = 'https://j-guyy.github.io';

// Newest first. A client asking for one of these gets it back; any other
// version gets the newest, and the client decides whether it can use it.
const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const MCP_SERVER_INFO = { name: 'j-guyy-adventures', title: 'j-guyy.github.io adventure trackers', version: '1.0.0' };

const MCP_INSTRUCTIONS = `Data behind Justin Guyette's adventure site, ${SITE_URL}.
- Activities are his Strava activities that have a GPS start point (indoor and manual entries aren't stored), refreshed nightly. Each has a sport type, date, distance, moving time, elevation gain and the country / state where it started. Strava links: https://www.strava.com/activities/<id>.
- The "hunters" on ${SITE_URL}/strava.html track what his GPS routes have reached: US counties, national parks and other federal lands, state parks, the 200 largest US metros, EPA ecoregions, Colorado mountain passes, map tiles, and mountain summits. Counties, parks, state parks, metros, ecoregions and map tiles are brought up to date at every Strava sync (nightly); summits and passes update when the site is opened, so they can lag the newest activities by a few days.
- The peak lists (Colorado 14ers, Adirondack 46ers, Northeast 115, Catskill 3500, US state high points, …) and travel lists (countries, US states, metros, national parks) are kept by hand on the site; a peak counts as climbed when ticked or summited on Strava, and get_peak_list says which.
- Distances come in km and mi, elevations in m and ft. Use the units the user uses.
Start with get_overview for headline numbers.`;

const MCP_CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Accept, Authorization, Mcp-Session-Id, Mcp-Protocol-Version',
};

// Each tools/call re-reads the stored blobs, so one request carries a bounded
// number of messages.
const MCP_MAX_BATCH = 20;

class McpRpcError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}

async function handleMcp(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: MCP_CORS_HEADERS });
    if (request.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405, headers: { ...MCP_CORS_HEADERS, Allow: 'POST, OPTIONS' } });
    }
    let body;
    try {
        body = await request.json();
    } catch {
        return mcpJson(rpcError(null, -32700, 'Parse error'), 400);
    }
    const batch = Array.isArray(body);
    const messages = batch ? body : [body];
    if (!messages.length) return mcpJson(rpcError(null, -32600, 'Invalid Request'), 400);
    if (messages.length > MCP_MAX_BATCH) {
        return mcpJson(rpcError(null, -32600, `Batch too large (max ${MCP_MAX_BATCH})`), 400);
    }

    const replies = [];
    for (const msg of messages) {
        const reply = await mcpDispatch(msg, env);
        if (reply) replies.push(reply);
    }
    // Only notifications (and responses): nothing to answer.
    if (!replies.length) return new Response(null, { status: 202, headers: MCP_CORS_HEADERS });
    return mcpJson(batch ? replies : replies[0]);
}

async function mcpDispatch(msg, env) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return rpcError(msg?.id ?? null, -32600, 'Invalid Request');
    const { id, method } = msg;
    if (typeof method !== 'string') return id === undefined ? rpcError(null, -32600, 'Invalid Request') : null;
    if (id === undefined || id === null) return null;   // a notification, e.g. notifications/initialized
    const params = msg.params || {};
    try {
        switch (method) {
            case 'initialize': {
                const asked = params.protocolVersion;
                return rpcResult(id, {
                    protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: MCP_SERVER_INFO,
                    instructions: MCP_INSTRUCTIONS,
                });
            }
            case 'ping':
                return rpcResult(id, {});
            case 'tools/list':
                return rpcResult(id, { tools: MCP_TOOLS.map(({ run, ...tool }) => tool) });
            case 'tools/call':
                return rpcResult(id, await mcpCallTool(params, env));
            default:
                return rpcError(id, -32601, `Method not found: ${method}`);
        }
    } catch (e) {
        if (e instanceof McpRpcError) return rpcError(id, e.code, e.message);
        console.error(`mcp ${method} failed: ${e.stack || e.message}`);
        return rpcError(id, -32603, 'Internal error');
    }
}

// A tool that fails returns isError with the reason (a bad argument, a
// missing KV blob), so the model can see it and retry; only an unknown tool
// is a protocol error.
async function mcpCallTool(params, env) {
    const tool = MCP_TOOLS.find(t => t.name === params.name);
    if (!tool) throw new McpRpcError(-32602, `Unknown tool: ${params.name}`);
    try {
        const result = await tool.run(params.arguments || {}, env);
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (e) {
        return { content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true };
    }
}

function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }

function mcpJson(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { ...MCP_CORS_HEADERS, 'Content-Type': 'application/json' },
    });
}

// ── MCP — data access ──

// Site files (names, peak lists) change only on a push, so each isolate keeps
// them for an hour on top of Cloudflare's own cache.
const SITE_CACHE_MS = 60 * 60 * 1000;
const siteJsonCache = new Map();

async function fetchSiteJson(path) {
    const hit = siteJsonCache.get(path);
    if (hit && Date.now() - hit.at < SITE_CACHE_MS) return hit.data;
    const res = await fetch(`${SITE_URL}/${path}`, { cf: { cacheTtl: 3600, cacheEverything: true } });
    if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
    const data = await res.json();
    siteJsonCache.set(path, { at: Date.now(), data });
    return data;
}

// Without the names file every tool still works and reports ids.
async function hunterNames() {
    try { return await fetchSiteJson('data/hunter-names.json'); } catch { return {}; }
}

async function loadActivities(env) {
    const [stored, geo] = await Promise.all([
        env.STRAVA_DATA.get(ACTIVITIES_KEY, 'json'),
        env.STRAVA_DATA.get(GEO_KEY, 'json'),
    ]);
    return { slim: stored?.slim || [], syncedAt: stored?.syncedAt || null, geo: geo || {} };
}

// Distance (`di`) was added to the stored activities after the rest; until
// the next sync rewrites them, older ones have none.
function distanceNote(slim) {
    const missing = slim.filter(a => typeof a.di !== 'number').length;
    return missing
        ? { note: `${missing} of ${slim.length} activities have no distance stored yet, so distance totals and filters skip them; the next nightly Strava sync fills it in.` }
        : {};
}

// GET /activities/by-country: per country activities started in (the geocode
// cache's Nominatim name) { count, sec, di, longest, latest }, where longest is
// the activity with the most moving time (not distance, so a long day on foot
// counts as much as a long ride) and latest the most recent. With
// ?country=<name> (repeatable) it instead lists every activity started in
// those countries, newest first; adding ?region=<name> (repeatable) narrows
// that list to those first-level regions (the geocode cache's `s`, e.g.
// Colorado). ?country=<name>&group=region instead totals the country's
// activities per region, like the country totals. The World Travel Countries
// table's Strava column and its pop-up read it, and the US Travel States
// table's (country=United States).
async function handleActivitiesByCountry(env, countries, { regions = [], group = null } = {}) {
    const [stored, geo] = await Promise.all([
        env.STRAVA_DATA.get(ACTIVITIES_KEY, 'json'),
        env.STRAVA_DATA.get(GEO_KEY, 'json'),
    ]);
    const slim = stored?.slim || [];
    const syncedAt = stored?.syncedAt || null;
    if (countries.length && group === 'region') {
        const wanted = new Set(countries);
        const inCountry = slim.filter(a => wanted.has(placeOf(geo || {}, a.l)?.c));
        return json({ countries, regions: activitiesByCountry(inCountry, geo || {}, 's'), syncedAt });
    }
    if (countries.length) {
        const wanted = new Set(countries);
        const wantedRegions = regions.length ? new Set(regions) : null;
        const activities = slim.filter(a => {
            const place = placeOf(geo || {}, a.l);
            return wanted.has(place?.c) && (!wantedRegions || wantedRegions.has(place?.s));
        })
            .sort((a, b) => byStartTime(b, a)).map(countryActivity);
        return json({ countries, regions, activities, syncedAt });
    }
    return json({ countries: activitiesByCountry(slim, geo || {}), syncedAt });
}

// GET /activities/near?at=<lat>,<lng>,<km> (repeatable, at most 250): for each
// place, the activities whose route passes within km of it, summed like
// /activities/by-country ({ count, sec, di, longest, latest }, or null), in
// the order asked. With &list=1 (one place) it lists those activities newest
// first instead. The World Travel Forbes 100 / wonders tables read it.
const NEAR_MAX_PLACES = 250;
const NEAR_MAX_KM = 50;

async function handleActivitiesNear(env, params) {
    const places = params.getAll('at').slice(0, NEAR_MAX_PLACES).map(s => {
        const [lat, lng, km] = s.split(',').map(Number);
        return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180
            ? { lat, lng, km: Math.min(Math.max(Number.isFinite(km) ? km : 2, 0.1), NEAR_MAX_KM) } : null;
    });
    if (!places.some(Boolean)) return json({ error: 'at=<lat>,<lng>,<km> required' }, 400);
    const stored = await env.STRAVA_DATA.get(ACTIVITIES_KEY, 'json');
    const slim = stored?.slim || [];
    const syncedAt = stored?.syncedAt || null;
    const hits = activitiesNear(slim, places);
    if (params.get('list') === '1') {
        const activities = hits[0].sort((a, b) => byStartTime(b, a)).map(countryActivity);
        return json({ activities, syncedAt });
    }
    const out = hits.map((acts, k) => {
        if (!places[k] || !acts.length) return null;
        const row = { count: 0, sec: 0, di: 0, longest: null, latest: null };
        for (const a of acts) {
            row.count++;
            row.sec += a.m || 0;
            row.di += a.di || 0;
            if ((a.m || 0) > 0 && (!row.longest || a.m > row.longest.m)) row.longest = a;
            if (!row.latest || byStartTime(a, row.latest) > 0) row.latest = a;
        }
        row.sec = Math.round(row.sec);
        row.di = Math.round(row.di);
        row.longest = row.longest && countryActivity(row.longest);
        row.latest = row.latest && countryActivity(row.latest);
        return row;
    });
    return json({ places: out, syncedAt });
}

// Per place, the activities whose route comes within its km (distance to
// each segment, flat-earth around the place). A route can't reach further
// from its start than its own distance, so only activities that start within
// distance + km of a place are decoded; most never are.
function activitiesNear(slim, places) {
    const hits = places.map(() => []);
    for (const a of slim) {
        if (!a.p || !Array.isArray(a.l)) continue;
        const reach = typeof a.di === 'number' ? a.di : Infinity;
        const near = [];
        places.forEach((pl, k) => {
            if (!pl) return;
            const limit = reach + pl.km * 1000 + 500;
            // A degree of latitude is ~111 km: most places fail this cheaply.
            if (Math.abs(a.l[0] - pl.lat) * 110000 > limit) return;
            if (haversineM(a.l[0], a.l[1], pl.lat, pl.lng) <= limit) near.push(k);
        });
        if (!near.length) continue;
        const pts = decodePolylineFlat(a.p);
        for (const k of near) if (routeWithin(pts, places[k])) hits[k].push(a);
    }
    return hits;
}

function routeWithin(pts, { lat, lng, km }) {
    const kx = 111.32 * Math.cos(lat * Math.PI / 180), ky = 110.574;
    const r2 = km * km;
    let px = (pts[1] - lng) * kx, py = (pts[0] - lat) * ky;
    if (px * px + py * py <= r2) return true;
    for (let i = 2; i < pts.length; i += 2) {
        const x = (pts[i + 1] - lng) * kx, y = (pts[i] - lat) * ky;
        const dx = x - px, dy = y - py, len2 = dx * dx + dy * dy;
        const t = len2 ? Math.min(1, Math.max(0, -(px * dx + py * dy) / len2)) : 0;
        const cx = px + t * dx, cy = py + t * dy;
        if (cx * cx + cy * cy <= r2) return true;
        px = x; py = y;
    }
    return false;
}

// A slim activity without its route or start point.
function countryActivity(a) {
    return { i: a.i, n: a.n, t: a.t, d: a.d, m: a.m ?? null, di: a.di ?? null, e: a.e ?? null };
}

// field: 'c' (country) or 's' (first-level region).
function activitiesByCountry(slim, geo, field = 'c') {
    const out = {};
    for (const a of slim) {
        const c = placeOf(geo, a.l)?.[field];
        if (!c || c === 'Unknown') continue;
        const row = out[c] || (out[c] = { count: 0, sec: 0, di: 0, longest: null, latest: null });
        row.count++;
        row.sec += a.m || 0;
        row.di += a.di || 0;
        if ((a.m || 0) > 0 && (!row.longest || a.m > row.longest.m)) row.longest = a;
        if (!row.latest || byStartTime(a, row.latest) > 0) row.latest = a;
    }
    for (const row of Object.values(out)) {
        row.sec = Math.round(row.sec);
        row.di = Math.round(row.di);
        row.longest = row.longest && countryActivity(row.longest);
        row.latest = row.latest && countryActivity(row.latest);
    }
    return out;
}

// The geocode cache is keyed by start point on a 0.01° grid (gridKey in
// js/strava.js); a few old entries are on the 0.1° grid.
function placeOf(geo, latlng) {
    if (!Array.isArray(latlng)) return null;
    const [lat, lng] = latlng;
    return geo[`${lat.toFixed(2)},${lng.toFixed(2)}`] || geo[`${lat.toFixed(1)},${lng.toFixed(1)}`] || null;
}

// ── MCP — argument helpers ──
// Bad arguments throw, and the message reaches the model (see mcpCallTool).

function argStr(v) {
    return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function argEnum(v, allowed, name, fallback) {
    if (v === undefined || v === null || v === '') return fallback;
    if (!allowed.includes(v)) throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
    return v;
}

function argInt(v, name, fallback, min, max) {
    if (v === undefined || v === null || v === '') return fallback;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
    return Math.min(Math.max(Math.round(n), min), max);
}

function argNum(v, name) {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${name} must be a number`);
    return n;
}

// YYYY, YYYY-MM or YYYY-MM-DD. Dates are compared as strings: `after` as is
// (2024 sorts before 2024-01-01), `before` against the same-length prefix, so
// before=2024 includes all of 2024.
function argDate(v, name) {
    const s = argStr(v);
    if (s === null) return null;
    if (!/^\d{4}(-\d{2}(-\d{2})?)?$/.test(s)) throw new Error(`${name} must be YYYY, YYYY-MM or YYYY-MM-DD`);
    return s;
}

function onOrAfter(date, after) { return !after || String(date || '') >= after; }
function onOrBefore(date, before) { return !before || String(date || '').slice(0, before.length) <= before; }

// Case- and accent-insensitive text for matching.
function fold(s) {
    return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

const round1 = (x) => Math.round(x * 10) / 10;
const M_PER_MI = 1609.344;
const FT_PER_M = 3.28084;

function firstVisit(d) {
    return d ? { date: d.date || null, activity: d.actName || null, activity_id: d.actId ?? null } : null;
}

// ── MCP — activities ──

// Sport groups accepted by the sport filter, besides Strava's own types.
// Mirrors GROUPS in js/strava.js, plus the mountain bike types.
const SPORT_GROUPS = {
    foot:    ['Run', 'TrailRun', 'VirtualRun', 'Hike', 'Walk', 'Snowshoe'],
    running: ['Run', 'TrailRun', 'VirtualRun'],
    bike:    ['Ride', 'GravelRide', 'MountainBikeRide', 'EMountainBikeRide', 'EBikeRide', 'VirtualRide', 'Handcycle', 'Velomobile'],
    snow:    ['AlpineSki', 'BackcountrySki', 'NordicSki', 'Snowboard', 'Snowkite'],
    water:   ['Swim', 'OpenWaterSwim', 'Kayaking', 'Rowing', 'Surfing', 'Windsurf', 'Kitesurf', 'Canoeing', 'StandUpPaddling', 'Sail'],
};
SPORT_GROUPS.cycling = SPORT_GROUPS.bike;

// Nominatim's country names, as the geocode cache stores them.
const COUNTRY_ALIASES = {
    us: 'united states', usa: 'united states', 'united states of america': 'united states', america: 'united states',
    uk: 'united kingdom', 'great britain': 'united kingdom', britain: 'united kingdom',
};

const ACTIVITY_FILTER_PROPS = {
    sport: { type: 'string', description: 'Strava sport type (Run, TrailRun, Ride, GravelRide, Hike, Walk, AlpineSki, BackcountrySki, NordicSki, Swim, Kayaking, …) or a group: foot, running, bike (= cycling), snow, water. Comma-separate several.' },
    after: { type: 'string', description: 'Only activities on or after this date: YYYY, YYYY-MM or YYYY-MM-DD.' },
    before: { type: 'string', description: 'Only activities on or before this date: YYYY, YYYY-MM or YYYY-MM-DD (before=2024 includes all of 2024).' },
    country: { type: 'string', description: 'Country the activity started in, e.g. "United States", "Spain", "UK".' },
    region: { type: 'string', description: 'State / province / region it started in, e.g. "Colorado", "Catalonia".' },
    name: { type: 'string', description: 'Text the activity title contains (case-insensitive).' },
    min_distance_km: { type: 'number', description: 'Minimum distance in km (1 mi = 1.609 km).' },
    max_distance_km: { type: 'number', description: 'Maximum distance in km.' },
    min_elevation_gain_m: { type: 'number', description: 'Minimum elevation gain in metres (1000 ft = 305 m).' },
};

// Returns the matching slim activities, each with its start place as `place`.
function filterActivities(slim, geo, args) {
    let types = null;
    const sport = argStr(args.sport);
    if (sport) {
        const known = new Map(slim.map(a => [a.t.toLowerCase(), a.t]));
        types = new Set();
        for (const token of sport.split(',').map(s => s.trim()).filter(Boolean)) {
            const key = token.toLowerCase();
            if (SPORT_GROUPS[key]) SPORT_GROUPS[key].forEach(t => types.add(t));
            else if (known.has(key)) types.add(known.get(key));
            else throw new Error(`Unknown sport "${token}". Groups: ${Object.keys(SPORT_GROUPS).join(', ')}. Types recorded: ${[...new Set(slim.map(a => a.t))].sort().join(', ')}`);
        }
    }
    const after = argDate(args.after, 'after');
    const before = argDate(args.before, 'before');
    const countryArg = argStr(args.country) && fold(args.country);
    const country = countryArg && (COUNTRY_ALIASES[countryArg] || countryArg);
    const region = argStr(args.region) && fold(args.region);
    const name = argStr(args.name) && fold(args.name);
    const minKm = argNum(args.min_distance_km, 'min_distance_km');
    const maxKm = argNum(args.max_distance_km, 'max_distance_km');
    const minGain = argNum(args.min_elevation_gain_m, 'min_elevation_gain_m');

    // An exact country name wins ("Niger" isn't "Nigeria"); otherwise a part
    // of one ("Korea" → "South Korea").
    const countryExact = country && Object.values(geo).some(g => fold(g?.c) === country);

    const out = [];
    for (const a of slim) {
        if (types && !types.has(a.t)) continue;
        if (!onOrAfter(a.d, after) || !onOrBefore(a.d, before)) continue;
        if (name && !fold(a.n).includes(name)) continue;
        if (minKm !== null && !(a.di >= minKm * 1000)) continue;
        if (maxKm !== null && !(a.di <= maxKm * 1000)) continue;
        if (minGain !== null && !((a.e || 0) >= minGain)) continue;
        const place = placeOf(geo, a.l);
        if (country && (countryExact ? fold(place?.c) !== country : !fold(place?.c).includes(country))) continue;
        if (region && !fold(place?.s).includes(region)) continue;
        out.push({ ...a, place });
    }
    return out;
}

function activityTotals(list) {
    let metres = 0, seconds = 0, gain = 0, noDistance = 0;
    for (const a of list) {
        if (typeof a.di === 'number') metres += a.di; else noDistance++;
        seconds += a.m || 0;
        gain += a.e || 0;
    }
    const noneKnown = list.length > 0 && noDistance === list.length;
    const totals = {
        count: list.length,
        distance_km: noneKnown ? null : round1(metres / 1000),
        distance_mi: noneKnown ? null : round1(metres / M_PER_MI),
        moving_hours: round1(seconds / 3600),
        elevation_gain_m: Math.round(gain),
        elevation_gain_ft: Math.round(gain * FT_PER_M),
    };
    // Activities stored before distance was (it fills in at the next sync).
    if (noDistance) totals.without_distance = noDistance;
    return totals;
}

function hoursMinutes(seconds) {
    const m = Math.round((seconds || 0) / 60);
    return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
}

function activityOut(a) {
    return {
        id: a.i,
        name: a.n,
        date: a.d,
        sport: a.t,
        distance_km: typeof a.di === 'number' ? round1(a.di / 1000) : null,
        distance_mi: typeof a.di === 'number' ? round1(a.di / M_PER_MI) : null,
        moving_time: hoursMinutes(a.m),
        elevation_gain_m: Math.round(a.e || 0),
        elevation_gain_ft: Math.round((a.e || 0) * FT_PER_M),
        ...(a.eh != null ? { high_point_m: Math.round(a.eh) } : {}),
        country: a.place?.c || null,
        region: a.place?.s || null,
    };
}

const ACTIVITY_SORTS = {
    date: a => a.d || '',
    distance: a => a.di ?? -1,
    elevation_gain: a => a.e || 0,
    moving_time: a => a.m || 0,
};

async function mcpSearchActivities(args, env) {
    const { slim, geo, syncedAt } = await loadActivities(env);
    const sort = argEnum(args.sort, Object.keys(ACTIVITY_SORTS), 'sort', 'date');
    const order = argEnum(args.order, ['desc', 'asc'], 'order', 'desc');
    const limit = argInt(args.limit, 'limit', 20, 1, 100);
    const matched = filterActivities(slim, geo, args);
    const key = ACTIVITY_SORTS[sort];
    const dir = order === 'asc' ? 1 : -1;
    matched.sort((a, b) => {
        const x = key(a), y = key(b);
        return (x < y ? -1 : x > y ? 1 : 0) * dir;
    });
    return {
        totals: activityTotals(matched),
        showing: Math.min(limit, matched.length),
        activities: matched.slice(0, limit).map(activityOut),
        synced_at: syncedAt ? new Date(syncedAt).toISOString() : null,
        ...distanceNote(slim),
    };
}

const STAT_GROUPS = {
    year:    a => (a.d || '').slice(0, 4) || 'unknown',
    month:   a => (a.d || '').slice(0, 7) || 'unknown',
    sport:   a => a.t,
    country: a => a.place?.c || 'unknown',
    region:  a => (a.place ? `${a.place.s || 'unknown'}, ${a.place.c}` : 'unknown'),
    none:    () => 'all',
};

async function mcpActivityStats(args, env) {
    const { slim, geo, syncedAt } = await loadActivities(env);
    const groupBy = argEnum(args.group_by, Object.keys(STAT_GROUPS), 'group_by', 'year');
    const matched = filterActivities(slim, geo, args);
    const buckets = new Map();
    for (const a of matched) {
        const k = STAT_GROUPS[groupBy](a);
        if (!buckets.has(k)) buckets.set(k, []);
        buckets.get(k).push(a);
    }
    const groups = [...buckets].map(([key, list]) => {
        const longest = list.reduce((best, a) => ((a.di ?? -1) > (best?.di ?? -1) ? a : best), null);
        const biggestClimb = list.reduce((best, a) => ((a.e || 0) > (best?.e || 0) ? a : best), null);
        return {
            [groupBy]: key,
            ...activityTotals(list),
            longest: longest?.di ? { name: longest.n, date: longest.d, id: longest.i, distance_km: round1(longest.di / 1000) } : null,
            biggest_climb: biggestClimb?.e ? { name: biggestClimb.n, date: biggestClimb.d, id: biggestClimb.i, elevation_gain_m: Math.round(biggestClimb.e) } : null,
        };
    });
    // Time groups in order; the rest busiest first.
    if (groupBy === 'year' || groupBy === 'month') groups.sort((a, b) => String(a[groupBy]).localeCompare(String(b[groupBy])));
    else groups.sort((a, b) => b.count - a.count);
    return {
        totals: activityTotals(matched),
        groups,
        synced_at: syncedAt ? new Date(syncedAt).toISOString() : null,
        ...distanceNote(slim),
    };
}

// ── MCP — hunters ──

// names: the hunter-names.json section; describe: [name, extra] → fields.
const MCP_HUNTERS = {
    county: {
        kv: COUNTIES_KEY, ids: 'fips', names: 'counties', total: () => SUMMARY_TOTALS.counties,
        describe: ([name, state]) => ({ name, state }),
    },
    national_park: {
        kv: PARKS_KEY, ids: 'ids', names: 'parks', total: () => SUMMARY_TOTALS.parks,
        describe: ([name, type]) => ({ name, type }),
    },
    state_park: {
        kv: STATE_PARKS_KEY, ids: 'ids', names: 'stateParks', total: () => SUMMARY_TOTALS.stateParks,
        describe: ([name, state]) => ({ name, state }),
    },
    metro: {
        kv: METRO_HUNTER_KEY, ids: 'ids', names: 'metros', total: () => SUMMARY_TOTALS.metros,
        describe: ([name, state, rank]) => ({ name, state, rank }),
    },
    ecoregion: {
        kv: ECOREGIONS_KEY, ids: 'codes', names: 'ecoregions', total: () => SUMMARY_TOTALS.ecoL4,
        describe: ([name, l3], names) => ({ name, level3: names.ecoL3?.[l3] ? `${l3} ${names.ecoL3[l3]}` : l3 }),
    },
    pass: {
        kv: PASSES_KEY, ids: 'ids', names: 'passes', total: (blob) => (blob?.catalogIds || []).length || null,
        describe: ([name, eleFt]) => ({ name, elevation_ft: eleFt ?? null }),
    },
};

async function mcpGetHunter(args, env) {
    const hunterKey = argEnum(args.hunter, Object.keys(MCP_HUNTERS), 'hunter');
    if (!hunterKey) throw new Error(`hunter is required: ${Object.keys(MCP_HUNTERS).join(', ')}`);
    const cfg = MCP_HUNTERS[hunterKey];
    const status = argEnum(args.status, ['visited', 'unvisited'], 'status', 'visited');
    const state = argStr(args.state)?.toUpperCase() || null;
    const query = argStr(args.query) && fold(args.query);
    const since = argDate(args.since, 'since');
    const sort = argEnum(args.sort, ['recent', 'oldest', 'name'], 'sort', status === 'visited' ? 'recent' : 'name');
    const limit = argInt(args.limit, 'limit', 50, 1, 500);

    const [blob, names] = await Promise.all([env.STRAVA_DATA.get(cfg.kv, 'json'), hunterNames()]);
    const table = names[cfg.names] || {};
    const visited = new Set((blob?.[cfg.ids] || []).filter(Boolean));
    const discoveries = blob?.discoveries || {};

    if (status === 'unvisited' && !Object.keys(table).length) {
        throw new Error('The names file (data/hunter-names.json) is unavailable, so unvisited items cannot be listed right now');
    }
    const ids = status === 'visited' ? [...visited] : Object.keys(table).filter(id => !visited.has(id));
    let items = ids.map(id => {
        const entry = table[id];
        return {
            id,
            ...(entry ? cfg.describe(entry, names) : { name: id }),
            ...(status === 'visited' ? { first_visit: firstVisit(discoveries[id]) } : {}),
        };
    });
    if (state) items = items.filter(it => String(it.state || '').toUpperCase() === state);
    if (query) items = items.filter(it => fold(it.name).includes(query) || fold(it.id).includes(query) || fold(it.level3).includes(query));
    if (since) items = items.filter(it => onOrAfter(it.first_visit?.date, since));

    const byDate = (a, b) => String(a.first_visit?.date || '').localeCompare(String(b.first_visit?.date || ''));
    if (sort === 'name') items.sort((a, b) => String(a.name).localeCompare(String(b.name)));
    else if (sort === 'oldest') items.sort(byDate);
    else items.sort((a, b) => byDate(b, a));

    return {
        hunter: hunterKey,
        visited: visited.size,
        total: cfg.total(blob),
        status,
        matched: items.length,
        showing: Math.min(limit, items.length),
        items: items.slice(0, limit),
        ...(blob ? {} : { note: 'This hunter has not been run on the site yet.' }),
    };
}

// ── MCP — summits and peak lists ──

function peakOut(p) {
    return {
        name: p.name,
        elevation_m: p.ele != null ? Math.round(p.ele) : null,
        elevation_ft: p.ele != null ? Math.round(p.ele * FT_PER_M) : null,
        lat: p.lat,
        lng: p.lng,
        activities: p.activities,
        first: firstVisit(p.first),
        last: firstVisit(p.last),
        osm_id: p.id,
    };
}

async function mcpGetSummits(args, env) {
    const query = argStr(args.query) && fold(args.query);
    const minEle = argNum(args.min_elevation_m, 'min_elevation_m');
    const since = argDate(args.since, 'since');
    const sort = argEnum(args.sort, ['elevation', 'recent', 'first', 'count', 'name'], 'sort', 'elevation');
    const limit = argInt(args.limit, 'limit', 50, 1, 300);

    const all = await listSummitedPeaks(env);
    let peaks = all;
    if (query) peaks = peaks.filter(p => fold(p.name).includes(query));
    if (minEle !== null) peaks = peaks.filter(p => (p.ele || 0) >= minEle);
    if (since) peaks = peaks.filter(p => onOrAfter(p.last?.date, since));
    const sorters = {
        elevation: (a, b) => (b.ele || 0) - (a.ele || 0),
        recent: (a, b) => String(b.last?.date).localeCompare(String(a.last?.date)),
        first: (a, b) => String(a.first?.date).localeCompare(String(b.first?.date)),
        count: (a, b) => b.activities - a.activities || (b.ele || 0) - (a.ele || 0),
        name: (a, b) => String(a.name).localeCompare(String(b.name)),
    };
    peaks = [...peaks].sort(sorters[sort]);
    return {
        summited: all.length,
        matched: peaks.length,
        showing: Math.min(limit, peaks.length),
        peaks: peaks.slice(0, limit).map(peakOut),
    };
}

// Mirrors PEAK_LISTS in js/peaks-dashboard.js. type: the /travel KV type;
// key: the field identifying an entry; done: its completion flag; unit: the
// elevation unit in the file (feet unless noted); includes: lists this one
// takes peaks from — fill: region values their peaks lack, only: the keys to
// take (else all). The Northeast 115 file holds New England's 67; the 46
// Adirondack High Peaks and Slide + Hunter come from their own lists.
const MCP_PEAK_LISTS = {
    colorado_14ers:          { type: 'colorado14ers',     file: 'data/colorado14ers.json',           key: 'name',    done: 'climbed' },
    adirondack_46ers:        { type: 'adk46ers',          file: 'data/adirondack46ers.json',         key: 'name',    done: 'climbed' },
    northeast_115:           { type: 'northeast115',      file: 'data/northeast115.json',            key: 'name',    done: 'climbed', region: 'state',
                               includes: { adirondack_46ers: { fill: { state: 'NY' } },
                                           catskill_3500: { fill: { state: 'NY' }, only: ['Slide Mountain', 'Hunter Mountain'] } } },
    catskill_3500:           { type: 'catskill3500',      file: 'data/catskill3500.json',            key: 'name',    done: 'climbed' },
    lake_george_12ster:      { type: 'lakeGeorge12ster',  file: 'data/lakeGeorge12ster.json',        key: 'name',    done: 'climbed', region: 'side' },
    adirondack_29ers:        { type: 'adk29ers',          file: 'data/adk29ers.json',                key: 'name',    done: 'climbed', region: 'group', goal: 29 },
    us_state_highpoints:     { type: 'highpoints',        file: 'data/highPoints.json',              key: 'state',   done: 'visited', region: 'state' },
    british_isles_high_five: { type: 'britishIsles',      file: 'data/british-isles-high-five.json', key: 'name',    done: 'climbed', region: 'country', unit: 'm' },
    country_highpoints:      { type: 'countryHighpoints', file: 'data/country-highpoints.json',      key: 'country', done: 'climbed', region: 'country' },
};

// Same rules as stravaMatches() in js/peaks-dashboard.js: a summited OSM peak
// within 400 m of a list peak is that peak, or within 3 km when the names
// agree; one summit confirms at most one list peak, name matches first.
const STRAVA_NEAR_M = 400;
const STRAVA_NAMED_M = 3000;
const NAME_STOPWORDS = new Set(['mount', 'mt', 'mont', 'monte', 'mountain', 'pico', 'pic', 'peak',
    'cerro', 'gora', 'volcan', 'nevado', 'the', 'de', 'del', 'la', 'jabal', 'jebel', 'hill', 'doi', 'bukit', 'puncak']);

function haversineM(lat1, lng1, lat2, lng2) {
    const R = 6371000;
    const p1 = lat1 * Math.PI / 180, p2 = lat2 * Math.PI / 180;
    const dp = (lat2 - lat1) * Math.PI / 180;
    const dl = (lng2 - lng1) * Math.PI / 180;
    const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
}

function peakNameKeys(name) {
    return String(name || '').split(/[\/();,]/)
        .map(part => fold(part).replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)
            .filter(w => w && !NAME_STOPWORDS.has(w)).join(' '))
        .filter(k => k.length >= 2);
}

function peakNamesAgree(a, b) {
    const ka = peakNameKeys(a), kb = peakNameKeys(b);
    return ka.some(x => kb.some(y => x === y ||
        (Math.min(x.length, y.length) >= 4 && (x.includes(y) || y.includes(x)))));
}

function matchPeakList(items, summited) {
    const pairs = [];
    for (const item of items) {
        if (!Array.isArray(item.coords)) continue;
        const [lng, lat] = item.coords;
        for (const peak of summited) {
            const d = haversineM(lat, lng, peak.lat, peak.lng);
            if (d > STRAVA_NAMED_M) continue;
            const named = peakNamesAgree(item.name, peak.name);
            if (named || d <= STRAVA_NEAR_M) pairs.push({ item, peak, d, named });
        }
    }
    pairs.sort((a, b) => (b.named - a.named) || (a.d - b.d));
    const matches = new Map();
    const used = new Set();
    for (const { item, peak } of pairs) {
        if (matches.has(item) || used.has(peak.id)) continue;
        matches.set(item, peak);
        used.add(peak.id);
    }
    return matches;
}

// The list as the Peaks dashboard shows it: KV once seeded, else the /data
// file; coordinates (and, for lists not keyed by name, names) always from the
// file, so a fixed coordinate or renamed peak shows up.
async function loadPeakList(cfg, env) {
    const [stored, file] = await Promise.all([
        env.STRAVA_DATA.get(TRAVEL_KEYS[cfg.type], 'json'),
        fetchSiteJson(cfg.file).catch(() => null),
    ]);
    if (!Array.isArray(stored) || !stored.length) {
        if (!file) throw new Error('Peak list unavailable');
        return file;
    }
    if (file) {
        const byKey = new Map(file.map(item => [item[cfg.key], item]));
        for (const item of stored) {
            const ref = byKey.get(item[cfg.key]);
            if (!ref) continue;
            if (Array.isArray(ref.coords)) item.coords = ref.coords;
            if (cfg.key !== 'name' && ref.name) item.name = ref.name;
        }
    }
    return stored;
}

// A peak list's rows as get_peak_list reports them (the list plus what its
// `includes` take in), each matched against Strava's summits. Shared with the
// achievements feed's list completions.
async function peakListRows(cfg, env, summited) {
    const included = Object.entries(cfg.includes || {});
    const [own, ...others] = await Promise.all([loadPeakList(cfg, env),
        ...included.map(([key]) => loadPeakList(MCP_PEAK_LISTS[key], env))]);
    // Each list is matched on its own, as the page does, so a peak another list
    // takes in is confirmed (or not) the same way on both.
    const matches = new Map(matchPeakList(own, summited));
    const items = own.concat(...others.map((list, i) => {
        const [key, inc] = included[i];
        const keyField = MCP_PEAK_LISTS[key].key;
        const listMatches = matchPeakList(list, summited);
        return list.filter(item => !inc.only || inc.only.includes(item[keyField]))
            .map(item => {
                const copy = { ...inc.fill, ...item };
                if (listMatches.has(item)) matches.set(copy, listMatches.get(item));
                return copy;
            });
    }));
    return items.map(item => {
        const peak = matches.get(item);
        const ft = cfg.unit === 'm' ? Math.round(item.elevation * FT_PER_M) : item.elevation;
        return {
            name: item.name,
            ...(cfg.region ? { [cfg.region]: item[cfg.region] } : {}),
            ...(item.mainland ? { mainland: true } : {}),
            elevation_ft: ft ?? null,
            elevation_m: ft != null ? Math.round(ft / FT_PER_M) : null,
            // As on the Peaks page: climbed when ticked by hand or summited on Strava.
            climbed: Boolean(item[cfg.done]) || Boolean(peak),
            ticked: Boolean(item[cfg.done]),
            strava_first_summit: peak ? firstVisit(peak.first) : null,
        };
    });
}

async function mcpGetPeakList(args, env) {
    const listKey = argEnum(args.list, Object.keys(MCP_PEAK_LISTS), 'list');
    if (!listKey) throw new Error(`list is required: ${Object.keys(MCP_PEAK_LISTS).join(', ')}`);
    const cfg = MCP_PEAK_LISTS[listKey];
    const status = argEnum(args.status, ['all', 'climbed', 'not_climbed'], 'status', 'all');

    const rows = await peakListRows(cfg, env, await listSummitedPeaks(env));
    const climbed = rows.filter(r => r.climbed).length;
    const confirmed = rows.filter(r => r.strava_first_summit).length;
    const tickedOnly = rows.filter(r => r.ticked && !r.strava_first_summit).length;
    const shown = rows
        .filter(r => status === 'all' || (status === 'climbed') === r.climbed)
        .sort((a, b) => (b.elevation_ft || 0) - (a.elevation_ft || 0));
    return {
        list: listKey,
        climbed,
        total: rows.length,
        // Lists with alternates: any this many of them finish the list.
        ...(cfg.goal ? { needed: cfg.goal } : {}),
        strava_confirmed: confirmed,
        // Ticked by hand with no Strava summit: climbed before GPS recording,
        // not recorded, or the list point is too far from OSM's summit.
        ticked_not_on_strava: tickedOnly,
        peaks: shown,
    };
}

// ── MCP — travel ──

const CONTINENT_LISTS = {
    northAmericanCountries: 'North America', southAmericanCountries: 'South America',
    europeanCountries: 'Europe', asianCountries: 'Asia', africanCountries: 'Africa', oceaniaCountries: 'Oceania',
};

async function mcpGetTravel(args, env) {
    const kind = argEnum(args.kind, ['countries', 'us_states', 'us_metros', 'us_capitals', 'world_capitals', 'national_parks'], 'kind');
    if (!kind) throw new Error('kind is required: countries, us_states, us_metros, us_capitals, world_capitals, national_parks');
    const status = argEnum(args.status, ['all', 'visited', 'unvisited'], 'status', 'visited');
    const kv = env.STRAVA_DATA;

    let items = [];
    let byContinent = null;
    if (kind === 'countries') {
        const data = (await kv.get(TRAVEL_KEYS.countries, 'json')) || await fetchSiteJson('data/countries.json');
        byContinent = {};
        for (const [listKey, continent] of Object.entries(CONTINENT_LISTS)) {
            const list = data[listKey] || [];
            byContinent[continent] = { visited: list.filter(c => c.visited).length, total: list.length };
            items.push(...list.map(c => ({ name: c.name, continent, visited: Boolean(c.visited) })));
        }
    } else if (kind === 'us_states') {
        const data = (await kv.get(TRAVEL_KEYS.visitedStates, 'json')) || await fetchSiteJson('data/visitedStates.json');
        items = Object.entries(data).map(([name, visited]) => ({ name, visited: Boolean(visited) }));
    } else if (kind === 'us_metros') {
        const data = (await kv.get(TRAVEL_KEYS.metros, 'json')) || await fetchSiteJson('data/metros.json');
        items = data.map(m => ({ rank: m.rank, name: m.name, state: m.state, population: m.population, visited: Boolean(m.visited) }));
    } else if (kind === 'us_capitals') {
        // Like TravelAPI.fetchCapitals: names come from the file, and the
        // file's flags stand in until the list is first saved.
        const [stored, file] = await Promise.all([
            kv.get(TRAVEL_KEYS.capitals, 'json'),
            fetchSiteJson('data/stateCapitals.json'),
        ]);
        const done = Array.isArray(stored) && stored.length
            ? new Map(stored.map(c => [c.state, Boolean(c.visited)])) : null;
        items = file.map(c => ({ name: c.name, state: c.state, visited: done ? Boolean(done.get(c.state)) : Boolean(c.visited) }));
    } else if (kind === 'world_capitals') {
        // Like TravelAPI.fetchWorldCapitals: one capital per country, names
        // from the file, visited flags from KV once the list is first saved.
        const [stored, file] = await Promise.all([
            kv.get(TRAVEL_KEYS.worldCapitals, 'json'),
            fetchSiteJson('data/worldCapitals.json'),
        ]);
        const done = Array.isArray(stored) && stored.length
            ? new Map(stored.map(c => [c.country, Boolean(c.visited)])) : null;
        items = file.map(c => ({ name: c.name, country: c.country, visited: done ? Boolean(done.get(c.country)) : Boolean(c.visited) }));
    } else {
        // Like TravelAPI.fetchNationalParks: parks added to the file since the
        // list was seeded are appended with the file's flag.
        const [stored, file] = await Promise.all([
            kv.get(TRAVEL_KEYS.parks, 'json'),
            fetchSiteJson('data/nationalParks.json').catch(() => []),
        ]);
        const parks = Array.isArray(stored) && stored.length ? stored : file;
        const have = new Set(parks.map(p => p.name));
        for (const p of file) if (!have.has(p.name)) parks.push(p);
        items = parks.map(p => ({ name: p.name, state: p.state, visited: Boolean(p.visited) }))
            .sort((a, b) => a.name.localeCompare(b.name));
    }

    const visited = items.filter(i => i.visited).length;
    const shown = status === 'all' ? items : items.filter(i => i.visited === (status === 'visited'));
    return {
        kind,
        visited,
        total: items.length,
        ...(byContinent ? { by_continent: byContinent } : {}),
        status,
        items: status === 'all' ? shown : shown.map(({ visited: _, ...rest }) => rest),
    };
}

// ── MCP — overview and music ──

async function mcpGetOverview(args, env) {
    const [summary, progress, { slim, syncedAt }] = await Promise.all([
        buildSummary(env),
        env.STRAVA_DATA.get(PROGRESS_KEY, 'json'),
        loadActivities(env),
    ]);
    const bySport = {};
    for (const a of slim) (bySport[a.t] ||= []).push(a);
    const sports = Object.entries(bySport)
        .map(([sport, list]) => ({ sport, ...activityTotals(list) }))
        .sort((a, b) => b.count - a.count);
    const dates = slim.map(a => a.d).filter(Boolean).sort();
    // Every city / trail region computed so far, not just the latest.
    const coverage = (group) => Object.values(group || {}).map(({ ts, ...v }) => v);
    const { city, trail, generatedAt, activities, ...hunters } = summary;
    return {
        activities: {
            with_gps: slim.length,
            strava_total: activities?.total ?? null,
            first: dates[0] || null,
            latest: dates[dates.length - 1] || null,
            synced_at: syncedAt ? new Date(syncedAt).toISOString() : null,
            totals: activityTotals(slim),
            by_sport: sports,
            ...distanceNote(slim),
        },
        hunters,
        city_coverage: coverage(progress?.city),
        trail_coverage: coverage(progress?.trail),
        site: `${SITE_URL}/strava.html`,
    };
}

async function mcpGetTopSongs(args, env) {
    return musicLeaderboard(env, argInt(args.limit, 'limit', 25, 1, 200));
}

// ── MCP — tool list ──

const MCP_READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const MCP_TOOLS = [
    {
        name: 'get_overview',
        title: 'Overview',
        description: 'Headline numbers: activity totals (overall and per sport), every hunter\'s progress (counties, national parks, state parks, metros, ecoregions, map tiles incl. max cluster / square, peaks summited, Colorado passes) and city / trail coverage. Start here.',
        inputSchema: { type: 'object', properties: {} },
        annotations: MCP_READ_ONLY,
        run: mcpGetOverview,
    },
    {
        name: 'search_activities',
        title: 'Search activities',
        description: 'Find Strava activities by sport, date range, start country / region, title text, distance or climbing, sorted by date, distance, elevation gain or moving time. Returns totals over every match plus the top results.',
        inputSchema: {
            type: 'object',
            properties: {
                ...ACTIVITY_FILTER_PROPS,
                sort: { type: 'string', enum: Object.keys(ACTIVITY_SORTS), description: 'Default date.' },
                order: { type: 'string', enum: ['desc', 'asc'], description: 'Default desc (newest / biggest first).' },
                limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Activities to return (default 20).' },
            },
        },
        annotations: MCP_READ_ONLY,
        run: mcpSearchActivities,
    },
    {
        name: 'activity_stats',
        title: 'Activity statistics',
        description: 'Totals (count, distance, moving time, elevation gain, longest, biggest climb) grouped by year, month, sport, country or region, over activities matching the same filters as search_activities. E.g. running distance per year, or rides per country.',
        inputSchema: {
            type: 'object',
            properties: {
                group_by: { type: 'string', enum: Object.keys(STAT_GROUPS), description: 'Default year.' },
                ...ACTIVITY_FILTER_PROPS,
            },
        },
        annotations: MCP_READ_ONLY,
        run: mcpActivityStats,
    },
    {
        name: 'get_hunter',
        title: 'Hunter progress',
        description: 'Places a hunter has reached on GPS routes, each with the activity that first reached it — or, with status=unvisited, the ones still to go. Hunters: county (US counties), national_park (national parks, forests, wildlife refuges and other NPS / USFS / FWS lands), state_park, metro (200 largest US metros), ecoregion (EPA Level IV), pass (Colorado paved mountain passes, by bike).',
        inputSchema: {
            type: 'object',
            properties: {
                hunter: { type: 'string', enum: Object.keys(MCP_HUNTERS) },
                status: { type: 'string', enum: ['visited', 'unvisited'], description: 'Default visited.' },
                state: { type: 'string', description: 'Two-letter US state, e.g. CO (county, state_park, metro).' },
                query: { type: 'string', description: 'Text the name contains (for ecoregions also the Level III name).' },
                since: { type: 'string', description: 'Only first reached on or after this date (YYYY, YYYY-MM or YYYY-MM-DD).' },
                sort: { type: 'string', enum: ['recent', 'oldest', 'name'], description: 'Default recent (visited) / name (unvisited).' },
                limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Default 50.' },
            },
            required: ['hunter'],
        },
        annotations: MCP_READ_ONLY,
        run: mcpGetHunter,
    },
    {
        name: 'get_summits',
        title: 'Summits',
        description: 'Mountain summits reached on Strava activities (Mountain Hunter: named OpenStreetMap peaks within 50 m of a route), with elevation, how many activities reached each, and the first and latest visit. Use query to check a specific peak.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Text the peak name contains, e.g. "Longs".' },
                min_elevation_m: { type: 'number', description: 'Minimum elevation in metres (14,000 ft = 4267 m).' },
                since: { type: 'string', description: 'Only peaks visited on or after this date.' },
                sort: { type: 'string', enum: ['elevation', 'recent', 'first', 'count', 'name'], description: 'Default elevation.' },
                limit: { type: 'integer', minimum: 1, maximum: 300, description: 'Default 50.' },
            },
        },
        annotations: MCP_READ_ONLY,
        run: mcpGetSummits,
    },
    {
        name: 'get_peak_list',
        title: 'Peak list',
        description: 'A peak-bagging list from the Peaks page: each peak counts as climbed when it is ticked by hand (ticked) or summited on Strava (strava_first_summit, null when Strava has none — e.g. climbed before GPS recording).',
        inputSchema: {
            type: 'object',
            properties: {
                list: { type: 'string', enum: Object.keys(MCP_PEAK_LISTS) },
                status: { type: 'string', enum: ['all', 'climbed', 'not_climbed'], description: 'Default all.' },
            },
            required: ['list'],
        },
        annotations: MCP_READ_ONLY,
        run: mcpGetPeakList,
    },
    {
        name: 'get_travel',
        title: 'Travel lists',
        description: 'Hand-kept travel tracking from the US and World dashboards: countries visited (by continent), world capitals (one per country), US states, the 200 largest US metros, US state capitals, and US national parks.',
        inputSchema: {
            type: 'object',
            properties: {
                kind: { type: 'string', enum: ['countries', 'us_states', 'us_metros', 'us_capitals', 'world_capitals', 'national_parks'] },
                status: { type: 'string', enum: ['all', 'visited', 'unvisited'], description: 'Default visited.' },
            },
            required: ['kind'],
        },
        annotations: MCP_READ_ONLY,
        run: mcpGetTravel,
    },
    {
        name: 'get_top_songs',
        title: 'Top songs',
        description: 'Most-played songs on YouTube Music, counted from the daily history sync.',
        inputSchema: {
            type: 'object',
            properties: { limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 25.' } },
        },
        annotations: MCP_READ_ONLY,
        run: mcpGetTopSongs,
    },
];

// ── Strava OAuth ─────────────────────────────────────────────────────────────

async function getAccessToken(env) {
    const cached = await env.STRAVA_KV.get('tokens', 'json');
    const now = Math.floor(Date.now() / 1000);

    if (cached?.access_token && cached.expires_at > now + 300) {
        return cached.access_token;
    }

    const res = await fetch('https://www.strava.com/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            client_id: env.CLIENT_ID,
            client_secret: env.CLIENT_SECRET,
            refresh_token: cached?.refresh_token,
            grant_type: 'refresh_token'
        })
    });

    const tokens = await res.json();
    if (!tokens.access_token) {
        // Strava's answer goes to the worker log only: this error's message
        // reaches the page through the sync stream and status.
        console.error(`Token refresh failed (HTTP ${res.status}): ${JSON.stringify(tokens)}`);
        throw new Error(`Strava token refresh failed (HTTP ${res.status})`);
    }

    await env.STRAVA_KV.put('tokens', JSON.stringify({
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_at: tokens.expires_at
    }));

    return tokens.access_token;
}

// ── Achievements (homepage "Latest Achievements") ────────────────────────────
//
// GET /achievements: the newest things reached, one row per outing, built from
// data the site already keeps, never by hand:
//   county      County Hunter's first visits
//   ecoregion   a Level III ecoregion's first Level IV (Alaska regions are
//               their own Level III); Level IV patches would crowd the list
//   peak        a Peaks dashboard list peak (14ers, 46ers, state / country
//               high points, British Isles) on its first Strava summit
//   tile        Tile Hunter's max cluster or max square growing, found by
//               replaying every route in order (tileHistory); single tiles never count
//   best        an all-time #1 in the Dashboard's Best Efforts (INS_BEST_SPORTS
//               × distance / time / climbing in js/insights.js — keep in step),
//               once a sport has ACH_BEST_MIN_PRIOR activities before it
//   state, country, capital (state), world_capital, metro (top 100 only),
//   forbes     the hand-kept travel lists. They carry no dates, so the worker
//               notes the day each item is first seen checked (refreshTravelLog,
//               run after every /travel save and every sync; the first run is
//               the baseline and logs nothing) and ties it to the Strava
//               activity that reached it in the ACH_MATCH_DAYS before. A state,
//               country or top-100 metro Strava reached but the list hasn't
//               checked yet shows up on its own, at that activity.
// Rows: every item of one activity is one row, and rows of the same day that
// start in the same state / country merge, so a trip day with five counties,
// a new state, a capital and a metro is a single line. Items a list checked
// with no matching activity share one row per day.
//
// Response: { generatedAt, since, rows: [{ date, acts: [{ i, n, t, m, di, e }], place,
// items: [{ type, id, name, sub?, detail?, a? (the activity's id) }] }] }, newest first. The page
// colours and links each type (js/homepage.js ACH_TYPES).

const ACH_TRAVEL_KEY = 'achievements_travel';   // { since, seen: { type: [id] }, log: [{ k, id, date }] }
const ACH_TILES_KEY  = 'achievements_tiles';    // { v, sig, events: [{ actId, date, cluster?, square? }] }
const ACH_CACHE_KEY  = 'achievements_cache';    // { at, body } — the last response
const ACH_CACHE_MS = 10 * 60 * 1000;
// Hunter blobs the feed reads that a page can save (counties, metros and
// ecoregions are also found after each sync, but the page may get there first):
// a save drops the cached feed so the new rows show on the next load.
const ACH_FED_BY = new Set([COUNTIES_KEY, METRO_HUNTER_KEY, ECOREGIONS_KEY]);
const ACH_TILE_VERSION = 1;
const ACH_TZ = 'America/Denver';
const ACH_ROWS = 40;
const ACH_MATCH_DAYS = 30;
const ACH_BEST_MIN_PRIOR = 10;
const ACH_MASS_ADD = 25;          // more new items than this in one go is a re-seed, not a trip
const ACH_CITY_M = 15000;         // a route this close to a capital / Forbes city reached it
const ACH_METRO_M = 25000;

const ACH_US_STATES = {
    AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
    CT: 'Connecticut', DE: 'Delaware', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho',
    IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana',
    ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota',
    MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada',
    NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina',
    ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania',
    RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota', TN: 'Tennessee', TX: 'Texas',
    UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia',
    WI: 'Wisconsin', WY: 'Wyoming', DC: 'District of Columbia',
};

// GEO_COUNTRY_ALIASES in js/world-dashboard.js: Nominatim country names →
// countries.json names. Keep in step.
const ACH_GEO_COUNTRY_ALIASES = {
    'United States': 'United States of America', 'Puerto Rico': 'United States of America',
    'United States Virgin Islands': 'United States of America', Guam: 'United States of America',
    'Hong Kong': 'China', Macau: 'China', Macao: 'China', Czechia: 'Czech Republic', 'Türkiye': 'Turkey',
    'Viet Nam': 'Vietnam', 'Russian Federation': 'Russia', 'Republic of Korea': 'South Korea',
    'Holy See': 'Vatican City', Vatican: 'Vatican City', 'Cabo Verde': 'Cape Verde',
    'Democratic Republic of the Congo': 'DR Congo', "Côte d'Ivoire": 'Ivory Coast', 'The Bahamas': 'Bahamas',
    Greenland: 'Denmark', 'Faroe Islands': 'Denmark', Aruba: 'Netherlands', 'Curaçao': 'Netherlands',
    'Sint Maarten': 'Netherlands', 'Caribbean Netherlands': 'Netherlands',
    Gibraltar: 'United Kingdom', 'Isle of Man': 'United Kingdom', Jersey: 'United Kingdom', Guernsey: 'United Kingdom',
    Bermuda: 'United Kingdom', 'Cayman Islands': 'United Kingdom', 'French Polynesia': 'France',
    'New Caledonia': 'France', Martinique: 'France', Guadeloupe: 'France', 'Réunion': 'France', 'French Guiana': 'France',
    'Christmas Island': 'Australia', 'Norfolk Island': 'Australia', 'Cook Islands': 'New Zealand',
};
const achCountryOf = raw => ACH_GEO_COUNTRY_ALIASES[raw] || raw;

// INS_BEST_SPORTS / INS_BEST_CATS in js/insights.js.
const ACH_BEST_SPORTS = [
    { key: 'run',    label: 'Run',             types: ['Run', 'TrailRun'] },
    { key: 'ride',   label: 'Ride',            types: ['Ride', 'GravelRide', 'MountainBikeRide'] },
    { key: 'hike',   label: 'Hike',            types: ['Hike'] },
    { key: 'nordic', label: 'Nordic Ski',      types: ['NordicSki'] },
    { key: 'bc',     label: 'Backcountry Ski', types: ['BackcountrySki'] },
];
const ACH_BEST_CATS = [
    { key: 'dist', label: 'Furthest',      val: a => (a.di || 0) / M_PER_MI, fmt: v => `${v.toFixed(1)} mi` },
    { key: 'time', label: 'Longest',       val: a => a.m || 0,               fmt: v => `${Math.floor(v / 3600)}h ${String(Math.round(v % 3600 / 60)).padStart(2, '0')}m` },
    { key: 'elev', label: 'Most Climbing', val: a => (a.e || 0) * FT_PER_M,  fmt: v => `${Math.round(v).toLocaleString('en-US')} ft` },
];

const ACH_PEAK_LABELS = {
    colorado14ers: 'Colorado 14er', adk46ers: 'Adirondack 46er', northeast115: 'Northeast 115',
    catskill3500: 'Catskill 3500', lakeGeorge12ster: 'Lake George 12ster', adk29ers: 'Adirondack 29er', highpoints: 'State high point',
    britishIsles: 'British Isles High Five', countryHighpoints: 'Country high point',
};

// YYYY-MM-DD in Justin's time zone (the en-CA locale writes dates that way).
function achToday(ms = Date.now()) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: ACH_TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
}

function achAddDays(date, days) {
    const d = new Date(`${date}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

// ── Achievements — the hand-kept travel lists ──

// type → Map(id → { name, sub?, lat?, lng? }) of what each list has checked,
// or null when that list couldn't be read (so a failed read never looks like
// everything being unchecked). Same sources as the dashboards (and
// mcpGetTravel): KV once seeded, else the /data file.
async function achTravelLists(env) {
    const kv = env.STRAVA_DATA;
    const safe = p => p.catch(e => { console.log(`achievements: ${e.message}`); return undefined; });
    const [states, countries, metros, capStored, capFile, wcapStored, wcapFile, forbes, worldCities, metroFile] = await Promise.all([
        safe(kv.get(TRAVEL_KEYS.visitedStates, 'json').then(d => d || fetchSiteJson('data/visitedStates.json'))),
        safe(kv.get(TRAVEL_KEYS.countries, 'json').then(d => d || fetchSiteJson('data/countries.json'))),
        safe(kv.get(TRAVEL_KEYS.metros, 'json')),
        safe(kv.get(TRAVEL_KEYS.capitals, 'json')),
        safe(fetchSiteJson('data/stateCapitals.json')),
        safe(kv.get(TRAVEL_KEYS.worldCapitals, 'json')),
        safe(fetchSiteJson('data/worldCapitals.json')),
        safe(fetchSiteJson('data/forbes100cities.json')),
        safe(fetchSiteJson('data/worldCities.json')),
        safe(fetchSiteJson('data/metros.json')),
    ]);
    const out = {};
    // How many items each list has, for list completions (achCompletions).
    const totals = {};

    out.state = states && typeof states === 'object' && !Array.isArray(states)
        ? new Map(Object.entries(states).filter(([, v]) => v).map(([name]) => [name, { name }])) : null;
    if (out.state) totals.state = Object.keys(states).length;

    out.country = null;
    if (countries && Object.keys(CONTINENT_LISTS).every(k => Array.isArray(countries[k]))) {
        out.country = new Map();
        for (const k of Object.keys(CONTINENT_LISTS)) {
            for (const c of countries[k]) if (c.visited) out.country.set(c.name, { name: c.name });
        }
        totals.country = new Set(Object.keys(CONTINENT_LISTS).flatMap(k => countries[k].map(c => c.name))).size;
    }

    // Coordinates from the file, flags from KV once the list was first saved.
    const flagged = (file, stored, key) => {
        if (!Array.isArray(file)) return null;
        const done = Array.isArray(stored) && stored.length ? new Map(stored.map(c => [c[key], Boolean(c.visited)])) : null;
        return file.filter(c => (done ? done.get(c[key]) : c.visited));
    };
    const caps = flagged(capFile, capStored, 'state');
    out.capital = caps && new Map(caps.map(c => [c.state, {
        name: c.name, sub: ACH_US_STATES[c.state] || c.state, lat: c.coords?.[1], lng: c.coords?.[0],
    }]));
    if (caps) totals.capital = capFile.length;
    const wcaps = flagged(wcapFile, wcapStored, 'country');
    out.world_capital = wcaps && new Map(wcaps.map(c => [c.country, {
        name: c.name, sub: c.country, lat: c.coords?.[1], lng: c.coords?.[0],
    }]));
    if (wcaps) totals.world_capital = wcapFile.length;

    const metroList = Array.isArray(metros) && metros.length ? metros : metroFile;
    out.metro = Array.isArray(metroList)
        ? new Map(metroList.filter(m => m.visited && m.rank <= 100).map(m => [String(m.rank), {
            name: m.name, sub: `#${m.rank}`, lat: m.coords?.[1], lng: m.coords?.[0],
        }])) : null;
    if (out.metro) totals.metro = metroList.filter(m => m.rank <= 100).length;

    // forbesRows in js/bucket-lists.js: a visited US metro or a worldCities city.
    if (Array.isArray(forbes) && Array.isArray(metroList) && Array.isArray(worldCities?.visitedCities)) {
        const norm = s => String(s).toLowerCase().replace(/[.,]/g, '').trim();
        const visitedMetros = new Set(metroList.filter(m => m.visited).map(m => norm(m.name)));
        const cities = new Set(worldCities.visitedCities.map(c => c.name));
        out.forbes = new Map(forbes
            .map((c, i) => ({ ...c, rank: i + 1 }))
            .filter(c => (c.country === 'USA' && visitedMetros.has(norm(c.name))) || cities.has(c.name))
            .map(c => [c.name, { name: c.name, sub: `#${c.rank}`, lat: c.coords?.[1], lng: c.coords?.[0] }]));
        totals.forbes = forbes.length;
    } else {
        out.forbes = null;
    }
    return { lists: out, totals, metroList: Array.isArray(metroList) ? metroList : [] };
}

// Notes the day each list item is first seen checked. An item unchecked again
// loses its note (a mistake undone); a burst of more than ACH_MASS_ADD at once
// (a list seeded for the first time) is taken as the new baseline.
async function refreshTravelLog(env, lists) {
    lists = lists || (await achTravelLists(env)).lists;
    const kv = env.STRAVA_DATA;
    const stored = await kv.get(ACH_TRAVEL_KEY, 'json');
    const today = achToday();
    const state = stored || { since: today, seen: {}, log: [] };
    let changed = !stored;
    for (const [type, map] of Object.entries(lists)) {
        if (!map) continue;
        const now = [...map.keys()];
        const before = state.seen[type];
        if (!Array.isArray(before)) { state.seen[type] = now; changed = true; continue; }
        const prev = new Set(before);
        const added = now.filter(id => !prev.has(id));
        const cur = new Set(now);
        const removed = new Set(before.filter(id => !cur.has(id)));
        if (!added.length && !removed.size) continue;
        if (removed.size) state.log = state.log.filter(e => !(e.k === type && removed.has(e.id)));
        if (stored && added.length <= ACH_MASS_ADD) {
            for (const id of added) state.log.push({ k: type, id, date: today });
        }
        state.seen[type] = now;
        changed = true;
    }
    if (changed) {
        await kv.put(ACH_TRAVEL_KEY, JSON.stringify(state));
        await kv.delete(ACH_CACHE_KEY);
    }
    return state;
}

// Never fails the save or sync it follows.
async function refreshAchievementsAfter(env, what, slim) {
    try {
        await refreshTravelLog(env);
        if (slim) await achTileEvents(env, slim);
        await env.STRAVA_DATA.delete(ACH_CACHE_KEY);
    } catch (e) {
        console.log(`achievements after ${what} failed: ${e.message}`);
    }
}

// ── Achievements — Tile Hunter records ──

// Replays every route oldest first into z14 tiles (sampled as detectTiles
// does) and reports each activity that grew the max cluster (connected tiles
// with all four neighbours visited, kept with a union-find) or the max square
// (largest fully visited N×N block, checked only around the activity's new
// tiles). Same definitions as summarizeTiles.
function tileHistory(slim) {
    const B = 14, M = (1 << B) - 1, ROW = 1 << B;
    const set = new Set();
    const parent = new Map(), size = new Map();
    const find = v => { let r = v; while (parent.get(r) !== r) r = parent.get(r); while (parent.get(v) !== r) { const n = parent.get(v); parent.set(v, r); v = n; } return r; };
    let maxCluster = 0, maxSquare = 0;
    const union = (a, b) => {
        let ra = find(a), rb = find(b);
        if (ra === rb) return;
        if (size.get(ra) < size.get(rb)) [ra, rb] = [rb, ra];
        parent.set(rb, ra);
        size.set(ra, size.get(ra) + size.get(rb));
        if (size.get(ra) > maxCluster) maxCluster = size.get(ra);
    };
    const isInterior = v => {
        const x = v >> B, y = v & M;
        return x > 0 && x < M && y > 0 && y < M && set.has(v - 1) && set.has(v + 1) && set.has(v - ROW) && set.has(v + ROW);
    };
    const promote = v => {
        if (parent.has(v) || !set.has(v) || !isInterior(v)) return;
        parent.set(v, v); size.set(v, 1);
        if (maxCluster < 1) maxCluster = 1;
        for (const n of [v - 1, v + 1, v - ROW, v + ROW]) if (parent.has(n)) union(v, n);
    };
    const run = (v, step) => {   // visited tiles in a line through v
        let n = 1;
        for (let u = v - step; set.has(u); u -= step) n++;
        for (let u = v + step; set.has(u); u += step) n++;
        return n;
    };
    // Largest fully visited square in the (2k-1)² window around v.
    const squareAround = (v, k) => {
        const x0 = (v >> B) - k + 1, y0 = (v & M) - k + 1, w = 2 * k - 1;
        const dp = new Int32Array((w + 1) * (w + 1));
        let best = 0;
        for (let j = 1; j <= w; j++) {
            for (let i = 1; i <= w; i++) {
                const x = x0 + i - 1, y = y0 + j - 1;
                if (x < 0 || y < 0 || x > M || y > M || !set.has((x << B) | y)) continue;
                const n = Math.min(dp[(j - 1) * (w + 1) + i], dp[j * (w + 1) + i - 1], dp[(j - 1) * (w + 1) + i - 1]) + 1;
                dp[j * (w + 1) + i] = n;
                if (n > best) best = n;
            }
        }
        return best;
    };

    const events = [];
    const acts = slim.filter(a => a.i && a.p).sort(byStartTime);
    for (const act of acts) {
        const pts = decodePolylineFlat(act.p);
        const fresh = [];
        const add = (lat, lng) => {
            const [x, y] = tileKeyOf(lat, lng).split(',').map(Number);
            if (!(x >= 0 && y >= 0 && x <= M && y <= M)) return;
            const v = (x << B) | y;
            if (!set.has(v)) { set.add(v); fresh.push(v); }
        };
        for (let k = 0; k < pts.length; k += 2) {
            const lat = pts[k], lng = pts[k + 1];
            add(lat, lng);
            if (k > 0) {
                const lat1 = pts[k - 2], lng1 = pts[k - 1];
                const steps = Math.max(1, Math.ceil(metresApart(lat1, lng1, lat, lng) / TILE_SAMPLE_M));
                for (let s = 0; s <= steps; s++) {
                    const t = s / steps;
                    add(lat1 + (lat - lat1) * t, lng1 + (lng - lng1) * t);
                }
            }
        }
        if (!fresh.length) continue;
        const clusterBefore = maxCluster, squareBefore = maxSquare;
        for (const v of fresh) {
            promote(v);
            for (const n of [v - 1, v + 1, v - ROW, v + ROW]) promote(n);
        }
        for (let grew = true; grew;) {
            grew = false;
            const k = maxSquare + 1;
            for (const v of fresh) {
                if (run(v, ROW) < k || run(v, 1) < k) continue;
                const s = squareAround(v, k);
                if (s >= k) { maxSquare = s; grew = true; break; }
            }
        }
        if (maxCluster > clusterBefore || maxSquare > squareBefore) {
            events.push({
                actId: act.i, date: act.d,
                ...(maxCluster > clusterBefore ? { cluster: [clusterBefore, maxCluster] } : {}),
                ...(maxSquare > squareBefore ? { square: [squareBefore, maxSquare] } : {}),
            });
        }
    }
    return events;
}

// The replay is redone only when the activity list changed (each sync).
async function achTileEvents(env, slim) {
    const routed = slim.filter(a => a.i && a.p);
    let idSum = 0;
    for (const a of routed) idSum = (idSum + Number(a.i) % 1000003) % 1000000007;
    const sig = `${routed.length}|${idSum}`;
    const stored = await env.STRAVA_DATA.get(ACH_TILES_KEY, 'json');
    if (stored?.v === ACH_TILE_VERSION && stored.sig === sig) return stored.events;
    const events = tileHistory(slim);
    await env.STRAVA_DATA.put(ACH_TILES_KEY, JSON.stringify({ v: ACH_TILE_VERSION, sig, events }));
    return events;
}

// ── Achievements — building the feed ──

async function handleAchievements(env) {
    const cached = await env.STRAVA_DATA.get(ACH_CACHE_KEY, 'json');
    if (cached && Date.now() - cached.at < ACH_CACHE_MS) {
        return json(cached.body, 200, { 'Cache-Control': `public, max-age=${SUMMARY_CACHE_SECONDS}` });
    }
    const body = await buildAchievements(env);
    await env.STRAVA_DATA.put(ACH_CACHE_KEY, JSON.stringify({ at: Date.now(), body }));
    return json(body, 200, { 'Cache-Control': `public, max-age=${SUMMARY_CACHE_SECONDS}` });
}

async function buildAchievements(env) {
    const kv = env.STRAVA_DATA;
    const [{ slim, geo }, counties, metroHunter, eco, names, travel, summited] = await Promise.all([
        loadActivities(env),
        kv.get(COUNTIES_KEY, 'json'),
        kv.get(METRO_HUNTER_KEY, 'json'),
        kv.get(ECOREGIONS_KEY, 'json'),
        hunterNames(),
        achTravelLists(env),
        listSummitedPeaks(env).catch(() => []),
    ]);
    const log = await refreshTravelLog(env, travel.lists);
    const tileEvents = await achTileEvents(env, slim).catch(e => { console.log(`tile history: ${e.message}`); return []; });
    const peakLists = await Promise.all(Object.values(MCP_PEAK_LISTS).map(cfg =>
        loadPeakList(cfg, env).then(items => ({ cfg, items })).catch(() => null)));
    const peakListDone = await Promise.all(Object.entries(MCP_PEAK_LISTS).map(([key, cfg]) =>
        peakListRows(cfg, env, summited).then(rows => ({ key, cfg, rows })).catch(() => null)));

    const byId = new Map(slim.map(a => [Number(a.i), a]));
    const items = [];   // { type, id, name, sub?, detail?, actId, date }
    const push = (item) => { if (item.date) items.push(item); };
    const fromDiscovery = d => ({ actId: d?.actId != null && byId.has(Number(d.actId)) ? Number(d.actId) : null, date: d?.date || null });

    // Counties (and which activities reached each state, for the state rows).
    const stateActs = new Map();   // state name → [activity]
    for (const [fips, d] of Object.entries(counties?.discoveries || {})) {
        const [name, abbr] = names.counties?.[fips] || [fips, ''];
        push({ type: 'county', id: fips, name, sub: abbr, ...fromDiscovery(d) });
        const act = byId.get(Number(d?.actId));
        const stateName = ACH_US_STATES[abbr];
        if (act && stateName) (stateActs.get(stateName) || stateActs.set(stateName, []).get(stateName)).push(act);
    }

    // Level III ecoregions: the first of their Level IVs.
    const ecoFirst = new Map();
    for (const [code, d] of Object.entries(eco?.discoveries || {})) {
        const l3 = names.ecoregions?.[code]?.[1] || String(code).replace(/[a-z]+$/i, '');
        const prev = ecoFirst.get(l3);
        if (!prev || String(d.date) < String(prev.date)) ecoFirst.set(l3, d);
    }
    for (const [l3, d] of ecoFirst) {
        push({ type: 'ecoregion', id: l3, name: names.ecoL3?.[l3] || `Ecoregion ${l3}`, sub: 'Level III', ...fromDiscovery(d) });
    }

    // Peaks dashboard list peaks, one item per summit even when it tops two lists.
    const peakItems = new Map();
    for (const list of peakLists) {
        if (!list) continue;
        for (const [item, peak] of matchPeakList(list.items, summited)) {
            // A list missing from ACH_PEAK_LABELS once left sub undefined and
            // the next list sharing a peak threw, failing the whole feed.
            const label = ACH_PEAK_LABELS[list.cfg.type] || 'Peak list';
            const have = peakItems.get(peak.id);
            if (have) { if (!have.sub.split(' · ').includes(label)) have.sub += ` · ${label}`; continue; }
            peakItems.set(peak.id, { type: 'peak', id: String(peak.id), name: item.name, sub: label, ...fromDiscovery(peak.first) });
        }
    }
    for (const it of peakItems.values()) push(it);

    // Tile records.
    for (const ev of tileEvents) {
        if (ev.cluster && ev.cluster[1] >= 10) {
            push({ type: 'tile', id: `cluster:${ev.actId}`, name: 'Max cluster', detail: `${ev.cluster[1].toLocaleString('en-US')} tiles`, actId: ev.actId, date: ev.date });
        }
        if (ev.square && ev.square[1] >= 3) {
            push({ type: 'tile', id: `square:${ev.actId}`, name: 'Max square', detail: `${ev.square[1]}×${ev.square[1]}`, actId: ev.actId, date: ev.date });
        }
    }

    // All-time Best Efforts.
    const sorted = [...slim].filter(a => a.d).sort(byStartTime);
    for (const sport of ACH_BEST_SPORTS) {
        const acts = sorted.filter(a => sport.types.includes(a.t));
        for (const cat of ACH_BEST_CATS) {
            let best = 0;
            acts.forEach((a, n) => {
                const v = cat.val(a);
                if (v > best) {
                    if (n >= ACH_BEST_MIN_PRIOR && best > 0) {
                        push({ type: 'best', id: `${sport.key}:${cat.key}:${a.i}`, name: `${cat.label} ${sport.label}`, detail: cat.fmt(v), actId: Number(a.i), date: a.d });
                    }
                    best = v;
                }
            });
        }
    }

    // Travel lists: the day an item was checked, tied to the activity that got
    // there; plus what Strava reached that a list hasn't checked yet.
    const placeIs = (a, test) => { const p = placeOf(geo, a.l); return Boolean(p && test(p)); };
    const near = (a, lat, lng, m) => {
        if (lat == null || lng == null) return false;
        if (Array.isArray(a.l) && haversineM(a.l[0], a.l[1], lat, lng) <= m) return true;
        if (!a.p) return false;
        const pts = decodePolylineFlat(a.p);
        for (let k = 0; k < pts.length; k += 2) if (metresApart(pts[k], pts[k + 1], lat, lng) <= m) return true;
        return false;
    };
    const metroDisc = new Map();   // metro rank → discovery
    for (const [id, d] of Object.entries(metroHunter?.discoveries || {})) {
        const rank = names.metros?.[id]?.[2];
        if (rank) metroDisc.set(String(rank), d);
    }
    const reached = {
        state: (id) => a => (stateActs.get(id) || []).includes(a) || placeIs(a, p => p.c === 'United States' && p.s === id),
        country: (id) => a => placeIs(a, p => achCountryOf(p.c) === id),
        capital: (id, it) => a => near(a, it.lat, it.lng, ACH_CITY_M),
        world_capital: (id, it) => a => near(a, it.lat, it.lng, ACH_CITY_M),
        forbes: (id, it) => a => near(a, it.lat, it.lng, ACH_CITY_M),
        metro: (id, it) => a => Number(metroDisc.get(id)?.actId) === Number(a.i) || near(a, it.lat, it.lng, ACH_METRO_M),
    };
    const describe = {
        state: (id) => ({ name: id }),
        country: (id) => ({ name: id }),
    };
    const lastChecked = {};   // list type → the newest logged check { date, actId }
    for (const entry of log.log || []) {
        const map = travel.lists[entry.k];
        const it = map?.get(entry.id);
        if (!it || !reached[entry.k]) continue;
        const from = achAddDays(entry.date, -ACH_MATCH_DAYS);
        const test = reached[entry.k](entry.id, it);
        const act = sorted.find(a => a.d >= from && a.d <= entry.date && test(a));
        const item = { type: entry.k, id: entry.id, name: it.name, ...(it.sub ? { sub: it.sub } : {}), actId: act ? Number(act.i) : null, date: act ? act.d : entry.date };
        push(item);
        const prev = lastChecked[entry.k];
        if (!prev || item.date > prev.date) lastChecked[entry.k] = { date: item.date, actId: item.actId };
    }
    for (const it of achCompletions(travel, lastChecked, peakListDone, byId)) push(it);
    for (const it of achCountyCompletions(counties, names, byId)) push(it);
    const logged = new Set((log.log || []).map(e => `${e.k}:${e.id}`));
    // Strava-only: a state / country / top-100 metro the list doesn't have yet.
    if (travel.lists.state) {
        for (const [stateName, acts] of stateActs) {
            if (travel.lists.state.has(stateName) || logged.has(`state:${stateName}`)) continue;
            const first = [...acts].sort(byStartTime)[0];
            push({ type: 'state', id: stateName, ...describe.state(stateName), actId: Number(first.i), date: first.d });
        }
    }
    if (travel.lists.country) {
        const firstIn = new Map();
        for (const a of sorted) {
            const c = placeOf(geo, a.l)?.c;
            if (!c || c === 'Unknown') continue;
            const name = achCountryOf(c);
            if (!firstIn.has(name)) firstIn.set(name, a);
        }
        for (const [name, a] of firstIn) {
            if (travel.lists.country.has(name) || logged.has(`country:${name}`)) continue;
            push({ type: 'country', id: name, name, actId: Number(a.i), date: a.d });
        }
    }
    if (travel.lists.metro) {
        for (const m of travel.metroList) {
            const id = String(m.rank);
            if (m.rank > 100 || travel.lists.metro.has(id) || logged.has(`metro:${id}`)) continue;
            const d = metroDisc.get(id);
            if (d) push({ type: 'metro', id, name: m.name, sub: `#${m.rank}`, ...fromDiscovery(d) });
        }
    }

    return { generatedAt: Date.now(), since: log.since, rows: achRows(items, byId, geo) };
}

// ── Achievements — lists completed ──

// A list checked off in full is its own gold "List Complete" item, on the day
// (and activity) of the item that finished it:
//   travel lists  the newest logged check. Items checked before the log began
//                 (achievements_travel's `since`) carry no date, so a list
//                 finished before then has nothing to date it by and stays out.
//   peak lists    the newest first Strava summit, when every peak has one; a
//                 peak ticked by hand without a Strava summit has no date, so
//                 such a list is left out (its card still turns gold).
// Adding a list: an entry here (travel) or in ACH_PEAK_COMPLETE (peaks).
const ACH_LIST_COMPLETE = {
    state:         { name: n => `All ${n} US States`,       href: '/us-dashboard.html?table=states' },
    capital:       { name: n => `All ${n} State Capitals`,  href: '/us-dashboard.html?table=capitals' },
    metro:         { name: n => `Top ${n} US Metros`,       href: '/us-dashboard.html?table=metros' },
    country:       { name: n => `All ${n} Countries`,       href: '/world-dashboard.html' },
    world_capital: { name: n => `All ${n} World Capitals`,  href: '/world-dashboard.html?table=capitals' },
    forbes:        { name: n => `All ${n} Forbes 100 Cities`, href: '/world-dashboard.html?table=forbes100' },
};
// MCP_PEAK_LISTS key → the Peaks page's list name and its ?list= type.
const ACH_PEAK_COMPLETE = {
    colorado_14ers: 'Colorado 14ers', adirondack_46ers: 'Adirondack 46ers', northeast_115: 'Northeast 115',
    catskill_3500: 'Catskill 3500', lake_george_12ster: 'Lake George 12ster', adirondack_29ers: 'Adirondack 29ers', us_state_highpoints: 'US State High Points',
    british_isles_high_five: 'British Isles High Five', country_highpoints: 'Country High Points',
};

function achCompletions(travel, lastChecked, peakListDone, byId) {
    const out = [];
    const actOf = id => (id != null && byId.has(Number(id)) ? Number(id) : null);
    for (const [type, cfg] of Object.entries(ACH_LIST_COMPLETE)) {
        const map = travel.lists[type];
        const total = travel.totals?.[type];
        const last = lastChecked[type];
        if (!map || !total || map.size < total || !last) continue;
        out.push({ type: 'complete', id: type, name: cfg.name(total), detail: `${total}/${total}`, href: cfg.href, actId: actOf(last.actId), date: last.date });
    }
    for (const list of peakListDone) {
        if (!list || !list.rows.length) continue;
        // Every peak, or cfg.goal of them; dated by the summit that got there.
        const n = list.cfg.goal || list.rows.length;
        const dates = list.rows.map(r => r.strava_first_summit).filter(d => d?.date)
            .sort((a, b) => a.date.localeCompare(b.date));
        if (dates.length < n) continue;
        const last = dates[n - 1];
        out.push({
            type: 'complete', id: list.key, name: ACH_PEAK_COMPLETE[list.key] || list.key, detail: `${n}/${n}`,
            href: `/peaks-dashboard.html?list=${list.cfg.type}`, actId: actOf(last.activity_id), date: last.date,
        });
    }
    return out;
}

// Every county of a state reached (County Hunter, against the boundary file's
// county count in hunter-names.json), dated by the county that finished it.
// One-county "states" (DC) don't count.
const ACH_COUNTY_WORD = { LA: 'Parishes', AK: 'Boroughs' };
function achCountyCompletions(counties, names, byId) {
    const totals = new Map();   // state abbr → county count
    for (const [, abbr] of Object.values(names.counties || {})) if (abbr) totals.set(abbr, (totals.get(abbr) || 0) + 1);
    const reached = new Map();  // state abbr → { n, last }
    for (const [fips, d] of Object.entries(counties?.discoveries || {})) {
        const abbr = names.counties?.[fips]?.[1];
        if (!abbr || !d?.date) continue;
        const r = reached.get(abbr) || reached.set(abbr, { n: 0, last: null }).get(abbr);
        r.n++;
        if (!r.last || String(d.date) > String(r.last.date)) r.last = d;
    }
    const out = [];
    for (const [abbr, r] of reached) {
        const total = totals.get(abbr) || 0;
        if (total < 2 || r.n < total) continue;
        const actId = r.last.actId != null && byId.has(Number(r.last.actId)) ? Number(r.last.actId) : null;
        out.push({
            type: 'complete', id: `counties:${abbr}`, name: `All ${ACH_US_STATES[abbr] || abbr} ${ACH_COUNTY_WORD[abbr] || 'Counties'}`,
            detail: `${total}/${total}`, href: '/strava.html#county', actId, date: r.last.date,
        });
    }
    return out;
}

// One row per activity, then one per day and start place; items a list checked
// without a matching activity share a row per day.
function achRows(items, byId, geo) {
    const groups = new Map();
    for (const it of items) {
        const key = it.actId != null ? `a:${it.actId}` : `d:${it.date}`;
        let g = groups.get(key);
        if (!g) {
            const act = it.actId != null ? byId.get(it.actId) : null;
            const p = act ? placeOf(geo, act.l) : null;
            g = { date: act ? act.d : it.date, acts: act ? [act] : [], place: p && p.c !== 'Unknown' ? p : null, items: [] };
            groups.set(key, g);
        }
        const { actId, date, ...rest } = it;
        g.items.push(actId != null ? { ...rest, a: actId } : rest);
    }

    // Newest first, so the cut keeps the latest rows whole. Then one card per
    // day: everything checked off that day merges, whatever state or country
    // it was in (counties in Texas and New Mexico the same day = one card).
    const newest = [...groups.values()].sort((a, b) =>
        b.date.localeCompare(a.date) || (b.acts[0] && a.acts[0] ? byStartTime(b.acts[0], a.acts[0]) : b.acts.length - a.acts.length));
    const rows = [];
    const byDay = new Map();
    // A completed list's day always makes the feed, however old (it's rare).
    const completeDays = new Set(items.filter(it => it.type === 'complete').map(it => it.date));
    for (const g of newest) {
        const into = byDay.get(g.date);
        if (into) {
            into.acts.push(...g.acts);
            into.items.push(...g.items);
            if (g.place) into.places.push(g.place);
            continue;
        }
        if (rows.length >= ACH_ROWS && !completeDays.has(g.date)) continue;
        const row = { date: g.date, acts: [...g.acts], items: [...g.items], places: g.place ? [g.place] : [] };
        byDay.set(g.date, row);
        rows.push(row);
    }
    const placeLabel = p => [p.s, p.c === 'United States' ? '' : p.c].filter(Boolean).join(', ');
    return rows.map(g => {
        const acts = g.acts.sort(byStartTime);
        // Places in the order the day's activities started.
        const order = new Map(acts.map((a, i) => [a.i, i]));
        const firstAct = new Map();
        for (const a of acts) {
            const p = placeOf(geo, a.l);
            if (p && p.c !== 'Unknown') { const k = placeLabel(p); if (!firstAct.has(k)) firstAct.set(k, order.get(a.i)); }
        }
        const labels = [...new Set(g.places.map(placeLabel).filter(Boolean))]
            .sort((x, y) => (firstAct.get(x) ?? 1e9) - (firstAct.get(y) ?? 1e9));
        return {
            date: g.date,
            acts: acts.map(a => {
                const p = placeOf(geo, a.l);
                return { i: a.i, n: a.n || '', t: a.t || '', m: a.m ?? null, di: a.di ?? null, e: a.e ?? null, p: p && p.c !== 'Unknown' ? placeLabel(p) : '' };
            }),
            place: labels.length > 1 && !labels.some(l => l.includes(','))
                ? `${labels.slice(0, -1).join(', ')} & ${labels[labels.length - 1]}`
                : labels.join(' · '),
            items: g.items,
        };
    });
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const MAPS_KEY_ORIGINS = ['https://j-guyy.github.io', 'http://localhost:8000'];

// ── Family Timeline (private family map, /family/*) ──────────────────────────
//
// The data behind the unlisted /family/ page: where each family member lived
// and travelled, and their life events. Everything here, GET included, needs a
// session; nothing else in this worker reads FAMILY_DB, and user-worker.js
// refuses /family/* (it hands invited Strava users an env whose
// TRAVEL_PASSWORD is their own token, so isAdmin() must never be trusted here
// on a forwarded request).
//
// Sessions: a random bearer token (Authorization: Bearer …), stored only as a
// SHA-256 hash, ended after FAMILY_SESSION_IDLE_S without use. The owner gets
// one from the admin password (POST /family/owner-login); a relative gets one
// by redeeming a one-time invite link (POST /family/redeem, sent by the page's
// "Sign in" button, so a link preview that only opens the URL can't use it up).
//
// Data: the import file is one JSON document (FAMILY_FORMAT), people with their
// parents, residences, trips and events nested; /family/all and /family/export
// return the same shape, so an exported file re-imports unchanged. Import
// replaces the six data tables in one D1 batch (atomic) and never touches
// access, sessions or link requests. A snapshot of the data before every
// import or restore is kept (the newest FAMILY_SNAPSHOTS_KEPT), on top of D1
// Time Travel. Tables are created on first use, so an empty database bound as
// FAMILY_DB is all the setup needed.

const FAMILY_ORIGINS = ['https://j-guyy.github.io', 'http://localhost:8000'];
const FAMILY_FORMAT = 'family-timeline';
const FAMILY_VERSION = 1;
const FAMILY_SESSION_IDLE_S = 180 * 86400;    // a session unused this long ends
const FAMILY_TOUCH_S = 3600;                  // last-used is written at most hourly
const FAMILY_INVITE_TTL_S = 7 * 86400;        // an unused invite link expires
const FAMILY_SNAPSHOTS_KEPT = 10;
const FAMILY_IMPORT_MAX_CHARS = 1_500_000;    // under D1's 2 MB value limit
const FAMILY_MAX_PEOPLE = 500;
const FAMILY_MAX_PLACES = 3000;
const FAMILY_MAX_ROWS = 200;                  // residences / trips / events per person
const FAMILY_EVENT_TYPES = ['school', 'graduated', 'military', 'married', 'job', 'child_born', 'retired', 'other'];
// Per-IP limits: [max, window seconds]. Failed admin-password checks are
// shared by /auth/check and /family/owner-login.
const FAMILY_LIMITS = {
    admin:   [10, 900],
    redeem:  [10, 900],
    request: [5, 3600],
};

const FAMILY_SCHEMA = [
    `CREATE TABLE IF NOT EXISTS places (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, region TEXT, country TEXT,
        lat REAL NOT NULL, lng REAL NOT NULL, sort INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS people (
        id TEXT PRIMARY KEY, first_name TEXT NOT NULL, last_name TEXT, nickname TEXT,
        born TEXT NOT NULL, died TEXT, birth_place_id TEXT, death_place_id TEXT,
        branch TEXT, color TEXT, bio TEXT, sort INTEGER NOT NULL, gender TEXT)`,
    `CREATE TABLE IF NOT EXISTS parents (
        child_id TEXT NOT NULL, parent_id TEXT NOT NULL, sort INTEGER NOT NULL,
        PRIMARY KEY (child_id, parent_id))`,
    `CREATE TABLE IF NOT EXISTS residences (
        person_id TEXT NOT NULL, place_id TEXT NOT NULL, start_date TEXT NOT NULL,
        end_date TEXT, note TEXT, sort INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS trips (
        person_id TEXT NOT NULL, place_id TEXT NOT NULL, start_date TEXT NOT NULL,
        end_date TEXT NOT NULL, title TEXT, note TEXT, sort INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS events (
        person_id TEXT NOT NULL, date TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL,
        story TEXT, place_id TEXT, sort INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS family_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS access (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, invite_hash TEXT, invite_expires INTEGER,
        created INTEGER NOT NULL, last_seen INTEGER, revoked INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE IF NOT EXISTS sessions (
        hash TEXT PRIMARY KEY, access_id TEXT NOT NULL, created INTEGER NOT NULL,
        last_used INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS sessions_access ON sessions(access_id)`,
    `CREATE TABLE IF NOT EXISTS link_requests (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, note TEXT, created INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY, win_start INTEGER NOT NULL, count INTEGER NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT, created INTEGER NOT NULL, reason TEXT NOT NULL,
        summary TEXT NOT NULL, data TEXT NOT NULL)`,
];
const FAMILY_DATA_TABLES = ['events', 'trips', 'residences', 'parents', 'people', 'places'];

const FAMILY_MIGRATIONS = [
    'ALTER TABLE people ADD COLUMN gender TEXT',   // optional: female | male | nonbinary (relationship labels)
];
const FAMILY_GENDERS = ['female', 'male', 'nonbinary'];
const familySchemaReady = new WeakSet();

async function familyDb(env) {
    const db = env.FAMILY_DB;
    if (!db) return null;
    if (!familySchemaReady.has(db)) {
        await db.batch(FAMILY_SCHEMA.map(sql => db.prepare(sql)));
        // Columns added after the table was first created (CREATE TABLE IF NOT
        // EXISTS leaves an existing table alone). "duplicate column" = already there.
        for (const sql of FAMILY_MIGRATIONS) {
            try { await db.prepare(sql).run(); } catch (e) { if (!/duplicate column/i.test(String(e?.message || e))) throw e; }
        }
        familySchemaReady.add(db);
    }
    return db;
}

function familyHeaders(request) {
    const headers = {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        Vary: 'Origin',
    };
    const origin = request.headers.get('Origin');
    if (FAMILY_ORIGINS.includes(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
        headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-Admin-Password';
        headers['Access-Control-Max-Age'] = '600';
    }
    return headers;
}

function familyJson(request, data, status = 200, extra = {}) {
    return new Response(JSON.stringify(data), { status, headers: { ...familyHeaders(request), ...extra } });
}

const familyNow = () => Math.floor(Date.now() / 1000);

async function sha256Hex(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function randomToken(bytes = 32) {
    const a = crypto.getRandomValues(new Uint8Array(bytes));
    let s = '';
    for (const b of a) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomId() {
    return [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function readFamilyBody(request, maxChars = 20_000) {
    const text = await request.text();
    if (text.length > maxChars) return null;
    try {
        const data = JSON.parse(text);
        return data && typeof data === 'object' && !Array.isArray(data) ? data : null;
    } catch { return null; }
}

// ── Rate limits (per IP, fixed windows, in D1 so they are consistent) ──

async function familyRateKey(request, kind) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    return `${kind}:${(await sha256Hex(ip)).slice(0, 24)}`;
}

async function familyRateBlocked(db, key, kind) {
    const [max, win] = FAMILY_LIMITS[kind];
    const now = familyNow();
    const row = await db.prepare('SELECT win_start, count FROM rate_limits WHERE key = ?').bind(key).first();
    return !!row && row.win_start === now - (now % win) && row.count >= max;
}

async function familyRateHit(db, key, kind) {
    const [, win] = FAMILY_LIMITS[kind];
    const now = familyNow();
    const start = now - (now % win);
    await db.batch([
        db.prepare('DELETE FROM rate_limits WHERE win_start < ?').bind(now - 86400),
        db.prepare(`INSERT INTO rate_limits (key, win_start, count) VALUES (?1, ?2, 1)
            ON CONFLICT(key) DO UPDATE SET
                count = CASE WHEN win_start = ?2 THEN count + 1 ELSE 1 END,
                win_start = ?2`).bind(key, start),
    ]);
}

// /auth/check, with failed attempts counted against the shared admin limit.
async function handleAuthCheck(request, env) {
    const db = await familyDb(env).catch(() => null);
    const key = db ? await familyRateKey(request, 'admin') : null;
    if (db && await familyRateBlocked(db, key, 'admin')) return json({ error: 'Too many attempts' }, 429);
    if (isAdmin(request, env)) return json({ ok: true });
    if (db) await familyRateHit(db, key, 'admin');
    return unauthorized();
}

// ── Sessions ──

async function familyNewSession(db, accessId) {
    const token = randomToken();
    const now = familyNow();
    await db.prepare('INSERT INTO sessions (hash, access_id, created, last_used) VALUES (?, ?, ?, ?)')
        .bind(await sha256Hex(token), accessId, now, now).run();
    return token;
}

// The caller's session, or null. { accessId, role: 'owner' | 'viewer', name, hash }
async function familySession(request, db) {
    const m = (request.headers.get('Authorization') || '').match(/^Bearer ([A-Za-z0-9_-]{20,100})$/);
    if (!m) return null;
    const hash = await sha256Hex(m[1]);
    const row = await db.prepare(`SELECT s.access_id, s.last_used, a.name, a.revoked
        FROM sessions s LEFT JOIN access a ON a.id = s.access_id WHERE s.hash = ?`).bind(hash).first();
    if (!row) return null;
    const now = familyNow();
    const owner = row.access_id === 'owner';
    if (now - row.last_used > FAMILY_SESSION_IDLE_S || (!owner && (row.name == null || row.revoked))) {
        await db.prepare('DELETE FROM sessions WHERE hash = ?').bind(hash).run();
        return null;
    }
    if (now - row.last_used > FAMILY_TOUCH_S) {
        const stmts = [db.prepare('UPDATE sessions SET last_used = ? WHERE hash = ?').bind(now, hash)];
        if (!owner) stmts.push(db.prepare('UPDATE access SET last_seen = ? WHERE id = ?').bind(now, row.access_id));
        await db.batch(stmts);
    }
    return { accessId: row.access_id, role: owner ? 'owner' : 'viewer', name: owner ? 'Owner' : row.name, hash };
}

// ── Router ──

async function handleFamily(request, env, path) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: familyHeaders(request) });
    try {
        const db = await familyDb(env);
        if (!db) return familyJson(request, { error: 'Not available' }, 503);
        const post = request.method === 'POST';
        const get = request.method === 'GET';

        // Open endpoints: each checks its own credential and is rate-limited.
        if (path === '/family/owner-login' && post) return await familyOwnerLogin(request, env, db);
        if (path === '/family/redeem' && post) return await familyRedeem(request, db);
        if (path === '/family/request' && post) return await familyLinkRequest(request, db);

        const session = await familySession(request, db);
        if (!session) return familyJson(request, { error: 'Unauthorized' }, 401);
        const owner = session.role === 'owner';
        const ownerOnly = () => familyJson(request, { error: 'Owner only' }, 403);

        if (path === '/family/me' && get) return familyJson(request, { name: session.name, role: session.role });
        if (path === '/family/logout' && post) {
            await db.prepare('DELETE FROM sessions WHERE hash = ?').bind(session.hash).run();
            return familyJson(request, { ok: true });
        }
        if (path === '/family/all' && get) return familyJson(request, await familyExport(db));

        if (path === '/family/export' && get) {
            if (!owner) return ownerOnly();
            const day = new Date().toISOString().slice(0, 10);
            return familyJson(request, await familyExport(db), 200,
                { 'Content-Disposition': `attachment; filename="family-${day}.json"` });
        }
        if (path === '/family/import' && post) {
            if (!owner) return ownerOnly();
            const text = await request.text();
            if (text.length > FAMILY_IMPORT_MAX_CHARS) return familyJson(request, { error: 'File too large' }, 413);
            let data;
            try { data = JSON.parse(text); } catch { return familyJson(request, { error: 'Not valid JSON' }, 400); }
            return await familyImport(request, db, data, 'import');
        }
        if (path === '/family/snapshots' && get) {
            if (!owner) return ownerOnly();
            const { results } = await db.prepare(
                'SELECT id, created, reason, summary FROM snapshots ORDER BY id DESC').all();
            return familyJson(request, { snapshots: results.map(r => ({ ...r, summary: JSON.parse(r.summary) })) });
        }
        if (path === '/family/restore' && post) {
            if (!owner) return ownerOnly();
            const body = await readFamilyBody(request);
            const row = Number.isInteger(body?.id)
                ? await db.prepare('SELECT data FROM snapshots WHERE id = ?').bind(body.id).first() : null;
            if (!row) return familyJson(request, { error: 'No such snapshot' }, 404);
            return await familyImport(request, db, JSON.parse(row.data), 'restore');
        }
        if (path === '/family/access' && get) {
            if (!owner) return ownerOnly();
            return familyJson(request, await familyAccessList(db));
        }
        if (path === '/family/invite' && post) {
            if (!owner) return ownerOnly();
            const body = await readFamilyBody(request);
            const name = familyCleanText(body?.name, 60);
            if (!name) return familyJson(request, { error: 'A name is required' }, 400);
            const id = randomId();
            await db.prepare('INSERT INTO access (id, name, created) VALUES (?, ?, ?)').bind(id, name, familyNow()).run();
            return familyJson(request, { id, name, invite: await familyIssueInvite(db, id) });
        }
        if (path === '/family/new-link' && post) {
            if (!owner) return ownerOnly();
            const body = await readFamilyBody(request);
            const row = await familyAccessRow(db, body?.id);
            if (!row) return familyJson(request, { error: 'No such person' }, 404);
            await db.prepare('UPDATE access SET revoked = 0 WHERE id = ?').bind(row.id).run();
            return familyJson(request, { id: row.id, name: row.name, invite: await familyIssueInvite(db, row.id) });
        }
        if (path === '/family/revoke' && post) {
            if (!owner) return ownerOnly();
            const body = await readFamilyBody(request);
            const row = await familyAccessRow(db, body?.id);
            if (!row) return familyJson(request, { error: 'No such person' }, 404);
            await db.batch([
                db.prepare('UPDATE access SET revoked = 1, invite_hash = NULL, invite_expires = NULL WHERE id = ?').bind(row.id),
                db.prepare('DELETE FROM sessions WHERE access_id = ?').bind(row.id),
            ]);
            return familyJson(request, { ok: true });
        }
        if (path === '/family/request/dismiss' && post) {
            if (!owner) return ownerOnly();
            const body = await readFamilyBody(request);
            if (!Number.isInteger(body?.id)) return familyJson(request, { error: 'Expected { id }' }, 400);
            await db.prepare('DELETE FROM link_requests WHERE id = ?').bind(body.id).run();
            return familyJson(request, { ok: true });
        }
        return familyJson(request, { error: 'Not found' }, 404);
    } catch (err) {
        console.error(`family failed: ${err.stack || err.message}`);
        return familyJson(request, { error: 'Server error' }, 500);
    }
}

// ── Access: owner login, invites, redemption, link requests ──

async function familyOwnerLogin(request, env, db) {
    const key = await familyRateKey(request, 'admin');
    if (await familyRateBlocked(db, key, 'admin')) return familyJson(request, { error: 'Too many attempts' }, 429);
    if (!secretMatches(request.headers.get('X-Admin-Password'), env.TRAVEL_PASSWORD)) {
        await familyRateHit(db, key, 'admin');
        return familyJson(request, { error: 'Unauthorized' }, 401);
    }
    return familyJson(request, { token: await familyNewSession(db, 'owner'), name: 'Owner', role: 'owner' });
}

async function familyIssueInvite(db, id) {
    const token = randomToken();
    await db.prepare('UPDATE access SET invite_hash = ?, invite_expires = ? WHERE id = ?')
        .bind(await sha256Hex(token), familyNow() + FAMILY_INVITE_TTL_S, id).run();
    return `${id}.${token}`;
}

async function familyAccessRow(db, id) {
    if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) return null;
    return await db.prepare('SELECT * FROM access WHERE id = ?').bind(id).first();
}

// A wrong token, a used, expired or revoked link and an unknown id all get the
// same answer, after the same work.
async function familyRedeem(request, db) {
    const key = await familyRateKey(request, 'redeem');
    if (await familyRateBlocked(db, key, 'redeem')) return familyJson(request, { error: 'Too many attempts' }, 429);
    const body = await readFamilyBody(request);
    const m = typeof body?.invite === 'string' ? body.invite.match(/^([0-9a-f]{16})\.([A-Za-z0-9_-]{20,100})$/) : null;
    const row = m ? await db.prepare('SELECT * FROM access WHERE id = ?').bind(m[1]).first() : null;
    const given = await sha256Hex(m ? m[2] : randomToken());
    const stored = row?.invite_hash || '0'.repeat(64);
    const ok = secretMatches(given, stored) && !!row && !row.revoked && row.invite_expires > familyNow();
    if (!ok) {
        await familyRateHit(db, key, 'redeem');
        return familyJson(request, { error: 'invalid_link' }, 401);
    }
    // Use the link up first, and only if it is still the same link (two taps
    // at once can't both get a session).
    const used = await db.prepare('UPDATE access SET invite_hash = NULL, invite_expires = NULL, last_seen = ? WHERE id = ? AND invite_hash = ?')
        .bind(familyNow(), row.id, stored).run();
    if (!used.meta?.changes) return familyJson(request, { error: 'invalid_link' }, 401);
    return familyJson(request, { token: await familyNewSession(db, row.id), name: row.name, role: 'viewer' });
}

// "Request a new link" on the sign-in screen. Always answers ok, whatever the
// name, so it says nothing about who has access.
async function familyLinkRequest(request, db) {
    const key = await familyRateKey(request, 'request');
    if (await familyRateBlocked(db, key, 'request')) return familyJson(request, { error: 'Too many requests' }, 429);
    await familyRateHit(db, key, 'request');
    const body = await readFamilyBody(request, 4000);
    const name = familyCleanText(body?.name, 60);
    if (!name) return familyJson(request, { error: 'A name is required' }, 400);
    const { count } = await db.prepare('SELECT COUNT(*) AS count FROM link_requests').first();
    if (count < 200) {
        await db.prepare('INSERT INTO link_requests (name, note, created) VALUES (?, ?, ?)')
            .bind(name, familyCleanText(body?.note, 500), familyNow()).run();
    }
    return familyJson(request, { ok: true });
}

async function familyAccessList(db) {
    const now = familyNow();
    const [people, requests] = await db.batch([
        db.prepare(`SELECT a.id, a.name, a.created, a.last_seen, a.revoked, a.invite_expires,
                (SELECT COUNT(*) FROM sessions s WHERE s.access_id = a.id) AS sessions
            FROM access a ORDER BY a.created`),
        db.prepare('SELECT id, name, note, created FROM link_requests ORDER BY id'),
    ]);
    return {
        people: people.results.map(r => ({
            id: r.id, name: r.name, created: r.created, lastSeen: r.last_seen, revoked: !!r.revoked,
            sessions: r.sessions, linkPending: !!r.invite_expires && r.invite_expires > now,
            linkExpires: r.invite_expires,
        })),
        requests: requests.results,
    };
}

function familyCleanText(v, max) {
    if (typeof v !== 'string') return null;
    const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
    return s ? s.slice(0, max) : null;
}

// ── Data: export, validation, import ──

async function familyExport(db) {
    const q = sql => db.prepare(sql);
    const [places, people, parents, residences, trips, events, meta] = await db.batch([
        q('SELECT id, name, region, country, lat, lng FROM places ORDER BY sort'),
        q('SELECT * FROM people ORDER BY sort'),
        q('SELECT child_id, parent_id FROM parents ORDER BY child_id, sort'),
        q('SELECT * FROM residences ORDER BY person_id, sort'),
        q('SELECT * FROM trips ORDER BY person_id, sort'),
        q('SELECT * FROM events ORDER BY person_id, sort'),
        q("SELECT key, value FROM family_meta WHERE key IN ('updated', 'me')"),
    ]);
    const metaOf = (k) => meta.results.find(r => r.key === k)?.value || null;
    const byPerson = new Map(people.results.map(p => [p.id, {
        ...familyCompact({
            id: p.id, first_name: p.first_name, last_name: p.last_name, nickname: p.nickname,
            born: p.born, died: p.died, birth_place_id: p.birth_place_id, death_place_id: p.death_place_id,
            branch: p.branch, color: p.color, bio: p.bio, gender: p.gender,
        }),
        parents: [], residences: [], trips: [], events: [],
    }]));
    for (const r of parents.results) byPerson.get(r.child_id)?.parents.push(r.parent_id);
    for (const r of residences.results) {
        byPerson.get(r.person_id)?.residences.push(familyCompact({ place_id: r.place_id, start: r.start_date, end: r.end_date, note: r.note }));
    }
    for (const r of trips.results) {
        byPerson.get(r.person_id)?.trips.push(familyCompact({ place_id: r.place_id, start: r.start_date, end: r.end_date, title: r.title, note: r.note }));
    }
    for (const r of events.results) {
        byPerson.get(r.person_id)?.events.push(familyCompact({ date: r.date, type: r.type, title: r.title, story: r.story, place_id: r.place_id }));
    }
    return {
        format: FAMILY_FORMAT,
        version: FAMILY_VERSION,
        updated: metaOf('updated'),
        ...(metaOf('me') ? { me: metaOf('me') } : {}),
        places: places.results.map(p => familyCompact(p)),
        people: [...byPerson.values()],
    };
}

function familyCompact(obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj)) if (v !== null && v !== undefined && v !== '') out[k] = v;
    return out;
}

const FAMILY_DATE_RE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;

// A date as text ("1962", "1962-06", "1962-06-15") → its first and last day.
function familyDateRange(s) {
    const m = typeof s === 'string' ? s.match(FAMILY_DATE_RE) : null;
    if (!m) return null;
    const y = +m[1], mo = m[2] ? +m[2] : null, d = m[3] ? +m[3] : null;
    if (y < 1000 || (mo !== null && (mo < 1 || mo > 12))) return null;
    const pad = n => String(n).padStart(2, '0');
    const monthDays = mo ? new Date(Date.UTC(y, mo, 0)).getUTCDate() : null;
    if (d !== null && (d < 1 || d > monthDays)) return null;
    if (d !== null) return { first: s, last: s };
    if (mo !== null) return { first: `${m[1]}-${pad(mo)}-01`, last: `${m[1]}-${pad(mo)}-${pad(monthDays)}` };
    return { first: `${m[1]}-01-01`, last: `${m[1]}-12-31` };
}

// Checks an import file. Returns { errors } or { data } with the cleaned rows.
function validateFamily(input) {
    const errors = [];
    const err = (msg) => { if (errors.length < 50) errors.push(msg); };
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { errors: ['Expected a JSON object'] };
    if (input.format !== FAMILY_FORMAT || input.version !== FAMILY_VERSION) {
        return { errors: [`Expected "format": "${FAMILY_FORMAT}" and "version": ${FAMILY_VERSION}`] };
    }
    if (!Array.isArray(input.places) || !Array.isArray(input.people)) return { errors: ['Expected "places" and "people" arrays'] };
    if (input.places.length > FAMILY_MAX_PLACES) err(`At most ${FAMILY_MAX_PLACES} places`);
    if (input.people.length > FAMILY_MAX_PEOPLE) err(`At most ${FAMILY_MAX_PEOPLE} people`);
    if (errors.length) return { errors };

    const ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
    const text = (v, max) => (v === undefined || v === null ? null : typeof v === 'string' ? v.trim().slice(0, max) || null : undefined);

    const places = [];
    const placeIds = new Set();
    input.places.forEach((p, i) => {
        const where = `places[${i}]${typeof p?.id === 'string' ? ` (${p.id})` : ''}`;
        if (!p || typeof p !== 'object') return err(`${where}: expected an object`);
        if (typeof p.id !== 'string' || !ID_RE.test(p.id)) return err(`${where}: id must be lowercase letters, digits, - or _`);
        if (placeIds.has(p.id)) return err(`${where}: duplicate id`);
        placeIds.add(p.id);
        const name = text(p.name, 120);
        if (!name) err(`${where}: name is required`);
        if (!(Number.isFinite(p.lat) && Math.abs(p.lat) <= 90 && Number.isFinite(p.lng) && Math.abs(p.lng) <= 180)) {
            err(`${where}: lat and lng must be numbers`);
        }
        const region = text(p.region, 80), country = text(p.country, 80);
        if (region === undefined || country === undefined) err(`${where}: region and country must be text`);
        places.push({ id: p.id, name, region, country, lat: p.lat, lng: p.lng });
    });
    const placeRef = (id, where, field, required) => {
        if (id === undefined || id === null) { if (required) err(`${where}: ${field} is required`); return null; }
        if (!placeIds.has(id)) err(`${where}: ${field} "${id}" is not in places`);
        return id;
    };

    const personIds = new Set();
    for (const p of input.people) if (p && typeof p.id === 'string') personIds.add(p.id);
    const seen = new Set();
    const people = [], parents = [], residences = [], trips = [], events = [];
    const parentsOf = new Map();

    input.people.forEach((p, i) => {
        const where = `people[${i}]${typeof p?.id === 'string' ? ` (${p.id})` : ''}`;
        if (!p || typeof p !== 'object') return err(`${where}: expected an object`);
        if (typeof p.id !== 'string' || !ID_RE.test(p.id)) return err(`${where}: id must be lowercase letters, digits, - or _`);
        if (seen.has(p.id)) return err(`${where}: duplicate id`);
        seen.add(p.id);
        const first = text(p.first_name, 60);
        if (!first) err(`${where}: first_name is required`);
        const born = familyDateRange(p.born);
        if (!born) err(`${where}: born must be YYYY, YYYY-MM or YYYY-MM-DD`);
        const died = p.died == null ? null : familyDateRange(p.died);
        if (p.died != null && !died) err(`${where}: died must be YYYY, YYYY-MM or YYYY-MM-DD`);
        if (born && died && died.last < born.first) err(`${where}: died before born`);
        if (p.branch != null && (typeof p.branch !== 'string' || !/^[a-z0-9_-]{1,20}$/.test(p.branch))) err(`${where}: branch must be a short lowercase key`);
        if (p.color != null && (typeof p.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(p.color))) err(`${where}: color must look like #1a2b3c`);
        for (const f of ['last_name', 'nickname', 'bio']) if (text(p[f], 1) === undefined) err(`${where}: ${f} must be text`);
        if (p.death_place_id != null && p.died == null) err(`${where}: death_place_id without died`);
        if (p.gender != null && !FAMILY_GENDERS.includes(p.gender)) err(`${where}: gender must be ${FAMILY_GENDERS.join(', ')} or left out`);
        people.push({
            id: p.id, first_name: first, last_name: text(p.last_name, 60), nickname: text(p.nickname, 60),
            born: p.born, died: p.died ?? null,
            birth_place_id: placeRef(p.birth_place_id, where, 'birth_place_id', false),
            death_place_id: placeRef(p.death_place_id, where, 'death_place_id', false),
            branch: p.branch ?? null, color: p.color ? p.color.toLowerCase() : null, bio: text(p.bio, 4000),
            gender: p.gender ?? null,
        });

        // Dated items must fall within the life (by date ranges, so "1962"
        // and "1962-03" never disagree).
        const inLife = (r, label) => {
            if (born && r.last < born.first) err(`${where}: ${label} is before birth (${p.born})`);
            if (died && r.first > died.last) err(`${where}: ${label} is after death (${p.died})`);
        };
        const list = (name) => {
            const v = p[name] ?? [];
            if (!Array.isArray(v)) { err(`${where}: ${name} must be an array`); return []; }
            if (v.length > FAMILY_MAX_ROWS) { err(`${where}: at most ${FAMILY_MAX_ROWS} ${name}`); return []; }
            return v;
        };

        const ps = list('parents');
        if (ps.length > 2) err(`${where}: at most two parents`);
        const uniq = new Set();
        ps.forEach((pid) => {
            if (pid === p.id) return err(`${where}: a person can't be their own parent`);
            if (!personIds.has(pid)) return err(`${where}: parent "${pid}" is not in people`);
            if (uniq.has(pid)) return err(`${where}: parent "${pid}" listed twice`);
            uniq.add(pid);
            parents.push({ child_id: p.id, parent_id: pid, sort: uniq.size - 1 });
        });
        parentsOf.set(p.id, [...uniq]);

        list('residences').forEach((r, j) => {
            const w = `${where} residences[${j}]`;
            if (!r || typeof r !== 'object') return err(`${w}: expected an object`);
            const s = familyDateRange(r.start), e = r.end == null ? null : familyDateRange(r.end);
            if (!s) err(`${w}: start must be a date`);
            if (r.end != null && !e) err(`${w}: end must be a date`);
            if (s && e && e.last < s.first) err(`${w}: ends before it starts`);
            if (s) inLife(s, `residences[${j}]`);
            residences.push({ person_id: p.id, place_id: placeRef(r.place_id, w, 'place_id', true), start_date: r.start ?? null,
                end_date: r.end ?? null, note: text(r.note, 300), sort: j });
        });
        list('trips').forEach((t, j) => {
            const w = `${where} trips[${j}]`;
            if (!t || typeof t !== 'object') return err(`${w}: expected an object`);
            const s = familyDateRange(t.start), e = familyDateRange(t.end);
            if (!s || !e) err(`${w}: start and end must be dates (a trip needs an end)`);
            if (s && e && e.last < s.first) err(`${w}: ends before it starts`);
            if (s) inLife(s, `trips[${j}]`);
            trips.push({ person_id: p.id, place_id: placeRef(t.place_id, w, 'place_id', true), start_date: t.start ?? null,
                end_date: t.end ?? null, title: text(t.title, 120), note: text(t.note, 300), sort: j });
        });
        list('events').forEach((ev, j) => {
            const w = `${where} events[${j}]`;
            if (!ev || typeof ev !== 'object') return err(`${w}: expected an object`);
            const d = familyDateRange(ev.date);
            if (!d) err(`${w}: date must be YYYY, YYYY-MM or YYYY-MM-DD`);
            if (ev.type === 'born' || ev.type === 'died') err(`${w}: births and deaths come from born / died, not events`);
            else if (!FAMILY_EVENT_TYPES.includes(ev.type)) err(`${w}: type must be one of ${FAMILY_EVENT_TYPES.join(', ')}`);
            const title = text(ev.title, 160);
            if (!title) err(`${w}: title is required`);
            if (d) inLife(d, `events[${j}]`);
            events.push({ person_id: p.id, date: ev.date ?? null, type: ev.type, title, story: text(ev.story, 4000),
                place_id: placeRef(ev.place_id, w, 'place_id', false), sort: j });
        });
    });

    // No one may be their own ancestor.
    const state = new Map();   // id → 1 visiting, 2 done
    const visit = (id) => {
        if (state.get(id) === 2) return false;
        if (state.get(id) === 1) return true;
        state.set(id, 1);
        const cyc = (parentsOf.get(id) || []).some(visit);
        state.set(id, 2);
        return cyc;
    };
    for (const id of parentsOf.keys()) if (visit(id)) { err(`people: "${id}" is their own ancestor`); break; }

    // "me": whose point of view the page's relationship labels take ("Grandpa", "Aunt").
    if (input.me !== undefined && input.me !== null && (typeof input.me !== 'string' || !personIds.has(input.me))) {
        err(`me: "${input.me}" is not in people`);
    }

    if (errors.length) return { errors };
    return {
        data: {
            me: input.me || null,
            places: places.map((p, i) => ({ ...p, sort: i })),
            people: people.map((p, i) => ({ ...p, sort: i })),
            parents, residences, trips, events,
        },
    };
}

function familySummary(data) {
    return {
        people: data.people.length,
        places: data.places.length,
        residences: data.residences.length,
        trips: data.trips.length,
        events: data.events.length,
    };
}

// Replaces the data with a validated file, after saving what was there.
async function familyImport(request, db, input, reason) {
    const v = validateFamily(input);
    if (v.errors) return familyJson(request, { error: 'The file has problems', problems: v.errors }, 400);

    const current = await familyExport(db);
    const insert = (table, cols, rows) => db.prepare(
        `INSERT INTO ${table} (${cols.join(', ')}) SELECT ${cols.map(c => `json_extract(value, '$.${c}')`).join(', ')} FROM json_each(?)`,
    ).bind(JSON.stringify(rows));
    const now = familyNow();
    const stmts = [];
    if (current.people.length || current.places.length) {
        const curSummary = { people: current.people.length, places: current.places.length };
        stmts.push(
            db.prepare('INSERT INTO snapshots (created, reason, summary, data) VALUES (?, ?, ?, ?)')
                .bind(now, `before ${reason}`, JSON.stringify(curSummary), JSON.stringify(current)),
            db.prepare(`DELETE FROM snapshots WHERE id NOT IN (SELECT id FROM snapshots ORDER BY id DESC LIMIT ${FAMILY_SNAPSHOTS_KEPT})`),
        );
    }
    for (const t of FAMILY_DATA_TABLES) stmts.push(db.prepare(`DELETE FROM ${t}`));
    const d = v.data;
    stmts.push(
        insert('places', ['id', 'name', 'region', 'country', 'lat', 'lng', 'sort'], d.places),
        insert('people', ['id', 'first_name', 'last_name', 'nickname', 'born', 'died', 'birth_place_id',
            'death_place_id', 'branch', 'color', 'bio', 'gender', 'sort'], d.people),
        insert('parents', ['child_id', 'parent_id', 'sort'], d.parents),
        insert('residences', ['person_id', 'place_id', 'start_date', 'end_date', 'note', 'sort'], d.residences),
        insert('trips', ['person_id', 'place_id', 'start_date', 'end_date', 'title', 'note', 'sort'], d.trips),
        insert('events', ['person_id', 'date', 'type', 'title', 'story', 'place_id', 'sort'], d.events),
        db.prepare("INSERT INTO family_meta (key, value) VALUES ('updated', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .bind(new Date().toISOString()),
        db.prepare("DELETE FROM family_meta WHERE key = 'me'"),
    );
    if (d.me) stmts.push(db.prepare("INSERT INTO family_meta (key, value) VALUES ('me', ?)").bind(d.me));
    await db.batch(stmts);
    return familyJson(request, { ok: true, summary: familySummary(d) });
}

function handleMapsKey(request, env) {
    const origin = request.headers.get('Origin') || '';
    if (!MAPS_KEY_ORIGINS.includes(origin)) return json({ error: 'Forbidden' }, 403);
    // localhost needs its own CORS origin (CORS_HEADERS only allows the site)
    const headers = { 'Access-Control-Allow-Origin': origin, 'Cache-Control': 'private, max-age=3600', Vary: 'Origin' };
    if (!env.GOOGLE_MAPS_KEY) return json({ error: 'GOOGLE_MAPS_KEY is not set' }, 404, headers);
    return json({ key: env.GOOGLE_MAPS_KEY }, 200, headers);
}

function json(data, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { ...CORS_HEADERS, 'Content-Type': 'application/json', ...extraHeaders },
    });
}

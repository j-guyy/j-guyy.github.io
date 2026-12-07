// ── User Strava worker (user-strava) ─────────────────────────────────────
//
// The same API as worker.js, for anyone who connects their own Strava account
// (family and friends, or anyone invited), deployed as a separate Worker with its own KV and
// Durable Object so the owner's strava-worker is untouched. Configured by
// wrangler.user.toml and deployed by .github/workflows/deploy-user-worker.yml.
//
// How it reuses worker.js without changing it: every person's requests come in
// under /u/<athleteId>/…, and this file strips that prefix and calls worker.js's
// own fetch() with a per-person `env` whose KV bindings prefix every key with
// `u:<athleteId>:` and whose Durable Object namespace names one SyncRunner per
// person. So worker.js's single-user keys ('tokens', 'strava_activities', …)
// become that person's keys, and its sync, hunters and /summary work as is.
//
// Sign-in: /auth/start sends the person to Strava; /auth/callback stores their
// Strava tokens and gives the app a random session token, which the app sends
// as X-Admin-Password on every request. Only a SHA-256 of it is stored. Each
// person can read and change only their own data, and worker.js's admin checks
// (isAdmin compares the header with env.TRAVEL_PASSWORD) pass for them.
//
// Not served here: /mcp, /music and /family (owner-only features of worker.js).
//
// KV layout (one namespace, bound as both STRAVA_DATA and STRAVA_KV):
//   user:<id>         { id, name, tokenHashes: [..], connectedAt }
//   oauth_state:<n>   short-lived OAuth state (10 min TTL)
//   u:<id>:<key>      that person's copy of every worker.js key
//
// Secrets: CLIENT_ID, CLIENT_SECRET (the Strava API app's), optional
// USER_INVITE (when set, /auth/start needs ?invite=<it>). Var: APP_ORIGIN.

import base, { SyncRunner, backfillHeartRate } from './worker.js';

// Heart rate history (see "Heart rate zones" in worker.js): its own
// quarter-hourly cron, listed in wrangler.user.toml too, offset from the
// owner's. Each run serves one person (rotating), so a run stays within the
// Workers subrequest cap and the shared Strava limit; backfillHeartRate stops
// on its own once the app-wide usage passes its share.
const USER_HR_CRON = '3,18,33,48 * * * *';

const DEFAULT_APP_ORIGIN = 'https://j-guyy.github.io';
const MAX_SESSIONS = 5;          // devices signed in per person
const STATE_TTL_SECONDS = 600;

function appOrigin(env) { return env.APP_ORIGIN || DEFAULT_APP_ORIGIN; }

function corsHeaders(env) {
    return {
        'Access-Control-Allow-Origin': appOrigin(env),
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Password',
        'Access-Control-Max-Age': '86400',
    };
}

function jsonRes(env, data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { ...corsHeaders(env), 'Content-Type': 'application/json' },
    });
}

function redirect(url) {
    return new Response(null, { status: 302, headers: { Location: url } });
}

// ── Per-person env ───────────────────────────────────────────────────────────

function prefixKV(kv, prefix) {
    const k = key => prefix + key;
    return {
        get: (key, opts) => kv.get(k(key), opts),
        getWithMetadata: (key, opts) => kv.getWithMetadata(k(key), opts),
        put: (key, value, opts) => kv.put(k(key), value, opts),
        delete: key => kv.delete(k(key)),
        list: async (opts = {}) => {
            const res = await kv.list({ ...opts, prefix: prefix + (opts.prefix || '') });
            return { ...res, keys: res.keys.map(x => ({ ...x, name: x.name.slice(prefix.length) })) };
        },
    };
}

// One SyncRunner per person: worker.js names its runner 'strava-sync'; here the
// name carries the person, and every call tells the runner who it works for.
function scopedSyncRunner(ns, userId) {
    if (!ns) return ns;
    return {
        idFromName: name => ns.idFromName(`u:${userId}:${name}`),
        get: id => {
            const stub = ns.get(id);
            return {
                fetch: (input, init = {}) => {
                    const headers = new Headers(init.headers);
                    headers.set('X-Strava-User', String(userId));
                    return stub.fetch(input, { ...init, headers });
                },
            };
        },
    };
}

function scopedEnv(env, userId, password) {
    const prefix = `u:${userId}:`;
    return {
        ...env,
        STRAVA_DATA: prefixKV(env.STRAVA_DATA, prefix),
        STRAVA_KV: prefixKV(env.STRAVA_KV, prefix),
        SYNC_RUNNER: scopedSyncRunner(env.SYNC_RUNNER, userId),
        // worker.js's isAdmin() compares X-Admin-Password with this. The
        // caller has already been checked against their session token here.
        TRAVEL_PASSWORD: password || crypto.randomUUID(),
        MUSIC_DB: undefined,
        MUSIC_SYNC_TOKEN: undefined,
        FAMILY_DB: undefined,
    };
}

// ── Sessions ─────────────────────────────────────────────────────────────────

async function sha256(text) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function randomToken() {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    return [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function getUser(env, id) {
    return env.STRAVA_KV.get(`user:${id}`, 'json');
}

async function checkSession(env, user, request) {
    const token = request.headers.get('X-Admin-Password');
    if (!user || !token) return false;
    return (user.tokenHashes || []).includes(await sha256(token));
}

// ── OAuth ────────────────────────────────────────────────────────────────────

async function handleAuthStart(request, env, url) {
    if (env.USER_INVITE && url.searchParams.get('invite') !== env.USER_INVITE) {
        return redirect(`${appOrigin(env)}/connect/?error=invite`);
    }
    if (!env.CLIENT_ID || !env.CLIENT_SECRET) return redirect(`${appOrigin(env)}/connect/?error=setup`);
    const state = randomToken();
    await env.STRAVA_KV.put(`oauth_state:${state}`, '1', { expirationTtl: STATE_TTL_SECONDS });
    const auth = new URL('https://www.strava.com/oauth/authorize');
    auth.searchParams.set('client_id', env.CLIENT_ID);
    auth.searchParams.set('redirect_uri', `${url.origin}/auth/callback`);
    auth.searchParams.set('response_type', 'code');
    auth.searchParams.set('approval_prompt', 'auto');
    auth.searchParams.set('scope', 'read,activity:read_all');
    auth.searchParams.set('state', state);
    return redirect(auth.toString());
}

async function handleAuthCallback(env, url) {
    const back = reason => redirect(`${appOrigin(env)}/connect/?error=${reason}`);
    const state = url.searchParams.get('state') || '';
    if (!state || !(await env.STRAVA_KV.get(`oauth_state:${state}`))) return back('expired');
    await env.STRAVA_KV.delete(`oauth_state:${state}`);
    if (url.searchParams.get('error')) return back('denied');
    const scope = url.searchParams.get('scope') || '';
    if (!scope.split(',').includes('activity:read_all')) return back('scope');

    const res = await fetch('https://www.strava.com/oauth/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            client_id: env.CLIENT_ID,
            client_secret: env.CLIENT_SECRET,
            code: url.searchParams.get('code'),
            grant_type: 'authorization_code',
        }),
    });
    const tokens = await res.json().catch(() => ({}));
    const athlete = tokens.athlete;
    if (!res.ok || !tokens.refresh_token || !athlete?.id) {
        // A full athlete cap (Strava's limit on connected athletes) lands here.
        return back(tokens?.errors?.some?.(e => /limit/i.test(e.code || e.field || '')) ? 'full' : 'strava');
    }

    const id = String(athlete.id);
    const userEnv = scopedEnv(env, id);
    await userEnv.STRAVA_KV.put('tokens', JSON.stringify({
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_at: tokens.expires_at,
    }));

    const session = randomToken();
    const existing = await getUser(env, id);
    const name = [athlete.firstname, athlete.lastname].filter(Boolean).join(' ').trim() || `Athlete ${id}`;
    await env.STRAVA_KV.put(`user:${id}`, JSON.stringify({
        id,
        name,
        tokenHashes: [await sha256(session), ...(existing?.tokenHashes || [])].slice(0, MAX_SESSIONS),
        connectedAt: existing?.connectedAt || new Date().toISOString(),
    }));

    // First connection: start the first sync right away, so the app has
    // activities by the time it opens (or soon after).
    if (!existing && env.SYNC_RUNNER) {
        const stub = userEnv.SYNC_RUNNER.get(userEnv.SYNC_RUNNER.idFromName('strava-sync'));
        await stub.fetch('https://sync-runner/start', { method: 'POST' }).catch(() => {});
    }

    const first = (athlete.firstname || '').trim();
    const app = new URL(`${appOrigin(env)}/app/`);
    app.searchParams.set('user', '1');
    app.searchParams.set('k', `${id}.${session}`);
    if (first) app.searchParams.set('n', first);
    app.hash = 'home';
    return redirect(app.toString());
}

// Disconnect: revoke the app at Strava and delete everything stored for the
// person (Strava's terms require deleting a person's data when they leave).
async function handleDeleteAccount(env, id) {
    const userEnv = scopedEnv(env, id);
    const tokens = await userEnv.STRAVA_KV.get('tokens', 'json');
    if (tokens?.access_token) {
        await fetch('https://www.strava.com/oauth/deauthorize', {
            method: 'POST',
            headers: { Authorization: `Bearer ${tokens.access_token}` },
        }).catch(() => {});
    }
    let cursor;
    do {
        const page = await env.STRAVA_KV.list({ prefix: `u:${id}:`, cursor });
        await Promise.all(page.keys.map(k => env.STRAVA_KV.delete(k.name)));
        cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    await env.STRAVA_KV.delete(`user:${id}`);
    return jsonRes(env, { ok: true });
}

// ── Shared place names ───────────────────────────────────────────────────────
//
// The app names each activity's country / state by reverse-geocoding its
// start cell (0.01°, ~1 km) with Nominatim from the browser, one cell every
// 1.1 s, only while the page is open: a new account with 1,400 activities
// took many minutes and showed only a few states meanwhile. Place names don't
// depend on who was there, so /geo/all fills a person's missing cells from a
// pool: the owner's geocode cache (strava-worker, through the OWNER service
// binding) plus every cell anyone here has resolved. Only cells the person's
// own activities start in are returned, so nobody sees where others have been.

const SHARED_GEO_KEY = 'shared:strava_geo';

function gridKey(latlng) {
    return `${latlng[0].toFixed(2)},${latlng[1].toFixed(2)}`;
}

// A cell the page placed from region boundaries (`b`) is only provisional: a
// geocoded copy replaces it, and it never goes into the pool.
const resolved = v => v && v.c && v.c !== 'Unknown' && !v.b;

async function ownerGeo(env) {
    if (!env.OWNER) return {};
    try {
        const res = await env.OWNER.fetch('https://strava-worker/geo/all');
        return res.ok ? await res.json() : {};
    } catch {
        return {};
    }
}

async function handleGeoAll(env, id) {
    const userEnv = scopedEnv(env, id);
    const [own, stored, pool, owner] = await Promise.all([
        userEnv.STRAVA_DATA.get('strava_geo', 'json'),
        userEnv.STRAVA_DATA.get('strava_activities', 'json'),
        env.STRAVA_KV.get(SHARED_GEO_KEY, 'json'),
        ownerGeo(env),
    ]);
    const geo = { ...(own || {}) };
    for (const a of stored?.slim || []) {
        if (!Array.isArray(a.l) || a.l.length < 2) continue;
        const key = gridKey(a.l);
        if (resolved(geo[key])) continue;
        const known = (pool && pool[key]) || owner[key];
        if (resolved(known)) geo[key] = known;
    }
    return jsonRes(env, geo);
}

async function handleGeoSave(request, env, id) {
    const geo = await request.json();
    if (!geo || typeof geo !== 'object' || Array.isArray(geo)) return jsonRes(env, { error: 'Bad geo cache' }, 400);
    // worker.js stores it (merged, so a page's older cache never undoes the
    // lookups made after a sync).
    // worker.js requires admin on every save; the caller's session token was
    // checked in fetch() below, so pass it through as the scoped password.
    const password = request.headers.get('X-Admin-Password');
    const saved = await base.fetch(new Request('https://user-strava/geo/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Admin-Password': password },
        body: JSON.stringify(geo),
    }), scopedEnv(env, id, password));
    if (!saved.ok) return saved;
    // Add newly resolved cells to the pool for everyone else.
    const pool = (await env.STRAVA_KV.get(SHARED_GEO_KEY, 'json')) || {};
    let added = 0;
    for (const [key, v] of Object.entries(geo)) {
        if (resolved(v) && !resolved(pool[key])) { pool[key] = v; added++; }
    }
    if (added) await env.STRAVA_KV.put(SHARED_GEO_KEY, JSON.stringify(pool));
    return jsonRes(env, { ok: true, keys: Object.keys(geo).length });
}

// ── Shared peaks ─────────────────────────────────────────────────────────────
//
// Mountain Hunter needs every 2.5° cell an activity touches loaded with its
// OpenStreetMap peaks before it can find summits. A new account starts with
// none, and the page fills them from Overpass one cell at a time, only while
// the app is open and often rate limited, so a phone could go weeks with most
// of its summits (and state high points) missing. Peaks
// don't depend on who was there, so /peaks/all fills a person's missing or
// worse cells from the owner's peak cache, which already covers most places.
// Only cells the person's own activities touch are copied, and they are
// stored as the person's own right away, so the owner's ~25 MB cache isn't
// read again until one of those cells goes stale. Cells the owner doesn't have
// still load from Overpass on the page.
//
// Mirrors planMountainCells / cellIsFresh in js/strava.js (keep in step).

const PEAK_CELL_VERSION = 2;
const PEAK_CELL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PEAK_CELL_SAMPLE = 10;
const PEAKS_OWNER_CHECK_KEY = 'strava_peaks_owner_check';
const PEAKS_OWNER_RECHECK_MS = 24 * 60 * 60 * 1000;

function peakCellKey(lat, lng) {
    return `${Math.floor(lat / 2.5) * 2.5},${Math.floor(lng / 2.5) * 2.5}`;
}

function decodePolylinePairs(encoded, step, visit) {
    let index = 0, lat = 0, lng = 0, n = 0;
    while (index < encoded.length) {
        let b, shift = 0, result = 0;
        do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        lat += (result & 1) ? ~(result >> 1) : (result >> 1);
        shift = 0; result = 0;
        do { b = encoded.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        lng += (result & 1) ? ~(result >> 1) : (result >> 1);
        if (n++ % step === 0) visit(lat / 1e5, lng / 1e5);
    }
}

// Every cell any activity starts in or passes through (a superset of the
// page's, which counts only foot activities and rides).
function activityPeakCells(slim) {
    const keys = new Set();
    for (const a of slim || []) {
        if (Array.isArray(a.l) && a.l.length >= 2) keys.add(peakCellKey(a.l[0], a.l[1]));
        if (typeof a.p === 'string' && a.p) {
            decodePolylinePairs(a.p, PEAK_CELL_SAMPLE, (lat, lng) => keys.add(peakCellKey(lat, lng)));
        }
    }
    return keys;
}

// 0 = missing / failed, 1 = partial, 2 = complete under an older version,
// 3 = complete and current.
function peakCellQuality(c) {
    if (!c || c.failed || !Array.isArray(c.peaks)) return 0;
    if (c.partial) return 1;
    return c.v === PEAK_CELL_VERSION ? 3 : 2;
}

function peakCellFresh(c, now) {
    return peakCellQuality(c) === 3 && now - (c.ts || 0) < PEAK_CELL_TTL_MS;
}

function betterPeakCell(own, other) {
    const q = peakCellQuality(own), r = peakCellQuality(other);
    if (r !== q) return r > q;
    return r > 0 && (other.ts || 0) > (own.ts || 0);
}

async function ownerPeaks(env) {
    if (!env.OWNER) return {};
    try {
        const res = await env.OWNER.fetch('https://strava-worker/peaks/all');
        return res.ok ? ((await res.json()).cells || {}) : {};
    } catch {
        return {};
    }
}

async function handlePeaksAll(env, id) {
    const userEnv = scopedEnv(env, id);
    const [ownText, stored] = await Promise.all([
        userEnv.STRAVA_DATA.get('strava_peaks'),
        userEnv.STRAVA_DATA.get('strava_activities', 'json'),
    ]);
    let own = {};
    try { own = ownText ? JSON.parse(ownText) : {}; } catch { own = {}; }
    const cells = { ...(own.cells || {}) };
    const now = Date.now();
    const wanted = [...activityPeakCells(stored?.slim)].filter(key => !peakCellFresh(cells[key], now));
    // Cells the owner's cache couldn't improve last time aren't worth reading
    // its whole cache for again within a day (the page fetches them itself).
    const checked = (await userEnv.STRAVA_DATA.get(PEAKS_OWNER_CHECK_KEY, 'json')) || {};
    const skip = now - (checked.ts || 0) < PEAKS_OWNER_RECHECK_MS ? new Set(checked.keys || []) : new Set();
    let filled = 0;
    if (wanted.some(key => !skip.has(key))) {
        const owner = await ownerPeaks(env);
        const unimproved = [];
        for (const key of wanted) {
            if (betterPeakCell(cells[key], owner[key])) { cells[key] = owner[key]; filled++; }
            else unimproved.push(key);
        }
        await userEnv.STRAVA_DATA.put(PEAKS_OWNER_CHECK_KEY, JSON.stringify({ ts: now, keys: unimproved }));
    }
    if (!filled && ownText) {
        return new Response(ownText, { headers: { ...corsHeaders(env), 'Content-Type': 'application/json' } });
    }
    // Keep the filled cells, so the next visit (and /summits/peaks, which
    // joins summits with this cache) has them without reading the owner's.
    const merged = { ...own, cells };
    if (filled) {
        await userEnv.STRAVA_DATA.put('strava_peaks', JSON.stringify(merged));
        await userEnv.STRAVA_DATA.put('strava_peaks_meta', JSON.stringify({ cells: Object.keys(cells).length }));
    }
    return jsonRes(env, merged);
}

// ── Entry points ─────────────────────────────────────────────────────────────

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const path = url.pathname;

        if (request.method === 'OPTIONS') return new Response(null, { headers: corsHeaders(env) });

        try {
            if (path === '/auth/start') return await handleAuthStart(request, env, url);
            if (path === '/auth/callback') return await handleAuthCallback(env, url);

            const m = path.match(/^\/u\/(\d+)(\/.*)$/);
            if (!m) return jsonRes(env, { error: 'Not found' }, 404);
            const [, id, rest] = m;

            const user = await getUser(env, id);
            if (!(await checkSession(env, user, request))) return jsonRes(env, { error: 'Unauthorized' }, 401);

            if (rest === '/account' && request.method === 'GET') {
                return jsonRes(env, { id: user.id, name: user.name, connectedAt: user.connectedAt });
            }
            if (rest === '/account/delete' && request.method === 'POST') return await handleDeleteAccount(env, id);
            // /family is the owner's private family map. scopedEnv makes the
            // caller's own token pass worker.js's isAdmin(), so it must never
            // be forwarded.
            if (rest === '/mcp' || rest.startsWith('/music/') || rest === '/family' || rest.startsWith('/family/')) {
                return jsonRes(env, { error: 'Not found' }, 404);
            }

            // The ride high-point backfill makes one Strava detail call per
            // ride. Strava's rate limits belong to the API app, shared by
            // everyone here and the owner's strava-worker, so a new account's
            // hundreds of rides used them up and blocked syncs (429). Off here.
            if (rest === '/activities/backfill-elev') {
                return jsonRes(env, { processed: 0, remaining: 0, rateLimited: false, updated: [] });
            }
            if (rest === '/geo/all' && request.method === 'GET') return await handleGeoAll(env, id);
            if (rest === '/geo/save' && request.method === 'POST') return await handleGeoSave(request, env, id);
            if (rest === '/peaks/all' && request.method === 'GET') return await handlePeaksAll(env, id);

            const inner = new URL(request.url);
            inner.pathname = rest;
            const innerRequest = new Request(inner.toString(), request);
            const password = request.headers.get('X-Admin-Password');
            return await base.fetch(innerRequest, scopedEnv(env, id, password), ctx);
        } catch (err) {
            return jsonRes(env, { error: err.message }, 500);
        }
    },

    // Daily sync for everyone connected, through each person's SyncRunner;
    // the heart rate cron collects one person's heart rate history.
    async scheduled(event, env, ctx) {
        if (event?.cron === USER_HR_CRON) {
            ctx.waitUntil(backfillHeartRateForUsers(env)
                .then(r => console.log(`heart rate backfill: ${JSON.stringify(r)}`))
                .catch(err => console.log(`heart rate backfill failed: ${err.message}`)));
            return;
        }
        let cursor;
        do {
            const page = await env.STRAVA_KV.list({ prefix: 'user:', cursor });
            for (const k of page.keys) {
                const id = k.name.slice('user:'.length);
                await base.scheduled(event, scopedEnv(env, id), ctx);
            }
            cursor = page.list_complete ? null : page.cursor;
        } while (cursor);
    },
};

// Starting with a different person each quarter hour, run the backfill for
// the first one who still has heart rate history to collect.
async function backfillHeartRateForUsers(env) {
    const ids = [];
    let cursor;
    do {
        const page = await env.STRAVA_KV.list({ prefix: 'user:', cursor });
        page.keys.forEach(k => ids.push(k.name.slice('user:'.length)));
        cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    if (!ids.length) return { users: 0 };
    const start = Math.floor(Date.now() / (15 * 60 * 1000)) % ids.length;
    for (let k = 0; k < ids.length; k++) {
        const id = ids[(start + k) % ids.length];
        const r = await backfillHeartRate(scopedEnv(env, id));
        if (r.fetched || r.stop) return { user: id, ...r };
    }
    return { users: ids.length, fetched: 0 };
}

// worker.js's SyncRunner, told which person it syncs for. The person arrives
// with each call (X-Strava-User, set by scopedSyncRunner) and is kept in the
// object's storage for the alarm that runs the sync.
export class UserSyncRunner extends SyncRunner {
    constructor(state, env) {
        super(state, env);
        this.rootEnv = env;
        this.userId = null;
    }

    async useUser(id) {
        if (id && id !== this.userId) {
            this.userId = id;
            await this.state.storage.put('stravaUser', id);
        } else if (!this.userId) {
            this.userId = (await this.state.storage.get('stravaUser')) || null;
        }
        if (this.userId) this.env = scopedEnv(this.rootEnv, this.userId);
    }

    async fetch(request) {
        await this.useUser(request.headers.get('X-Strava-User'));
        return super.fetch(request);
    }

    async alarm() {
        await this.useUser(null);
        if (!this.userId) return;
        return super.alarm();
    }
}

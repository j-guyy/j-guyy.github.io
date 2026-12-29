// Tests for the activity sync (syncActivities / SyncRunner in worker.js):
// the full sync, the app's light sync (?light=1, Strava's newest page only)
// and the changes-only answer the page applies (syncedActivities in
// js/strava.js).
//
//   node --test tests/sync-worker.test.mjs      (no installs)
//
// worker.js is loaded as-is with in-memory KV and a fake Strava; every other
// fetch (the hunters' boundary files) fails, which the sync logs and skips.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const src = await readFile(new URL('../worker.js', import.meta.url), 'utf8');
const mod = await import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`);
const worker = mod.default;
const { SyncRunner } = mod;

const ADMIN_PW = 'test-admin-password';
const DAY = 86400;
const T0 = Date.UTC(2026, 0, 1) / 1000;

class FakeKV {
    constructor() { this.m = new Map(); }
    async get(k, type) {
        const v = this.m.get(k);
        if (v === undefined) return null;
        return type === 'json' ? JSON.parse(v) : v;
    }
    async put(k, v) { this.m.set(k, String(v)); }
    async delete(k) { this.m.delete(k); }
    async list({ prefix = '' } = {}) {
        return { keys: [...this.m.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name })), list_complete: true };
    }
}

// n made-up activities, one a day, every 5th indoor (no GPS).
function makeActivities(n) {
    const out = [];
    for (let k = 0; k < n; k++) out.push(activity(k + 1, T0 + k * DAY, k % 5 === 4));
    return out;
}
function activity(id, start, indoor = false) {
    return {
        id, name: `Activity ${id}`, sport_type: indoor ? 'WeightTraining' : 'Run',
        start_date: new Date(start * 1000).toISOString(),
        start_date_local: new Date(start * 1000).toISOString(),
        start_latlng: indoor ? [] : [40, -105],
        map: { summary_polyline: indoor ? '' : '_p~iF~ps|U_ulLnnqC' },
        total_elevation_gain: 10, moving_time: 1800, distance: 5000,
    };
}

// Strava's list: newest first, per_page / page as asked. Counts list calls.
function fakeStrava(acts) {
    const strava = { acts, listCalls: 0 };
    globalThis.fetch = async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.url);
        if (url.hostname === 'www.strava.com' && url.pathname === '/api/v3/athlete/activities' ||
            url.hostname === 'www.strava.com' && url.pathname === '/api/v3/activities') {
            strava.listCalls++;
            const per = Number(url.searchParams.get('per_page'));
            const page = Number(url.searchParams.get('page'));
            const sorted = [...strava.acts].sort((a, b) => Date.parse(b.start_date) - Date.parse(a.start_date));
            return Response.json(sorted.slice((page - 1) * per, page * per));
        }
        return new Response('not here', { status: 404 });
    };
    return strava;
}

function makeEnv() {
    const env = { STRAVA_DATA: new FakeKV(), STRAVA_KV: new FakeKV(), TRAVEL_PASSWORD: ADMIN_PW };
    env.STRAVA_KV.m.set('tokens', JSON.stringify({ access_token: 'x', refresh_token: 'y', expires_at: 4e9 }));
    return env;
}

// Reads an NDJSON sync stream to its end.
async function readStream(res) {
    const text = await res.text();
    return text.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
}

async function syncOverStream(env, q = '') {
    const res = await worker.fetch(new Request(`https://worker.test/activities/sync${q}`, {
        method: 'POST', headers: { 'X-Admin-Password': ADMIN_PW },
    }), env, { waitUntil() {} });
    const lines = await readStream(res);
    return lines.find(l => l.type === 'done') || lines.find(l => l.type === 'error');
}

const stored = env => env.STRAVA_DATA.get('strava_activities', 'json');

const quiet = () => { const log = console.log; console.log = () => {}; return () => { console.log = log; }; };

test('light sync reads one page and merges it into the stored list', async () => {
    const restore = quiet();
    try {
        const env = makeEnv();
        const strava = fakeStrava(makeActivities(450));
        const full = await syncOverStream(env);
        assert.equal(full.type, 'done');
        assert.equal(strava.listCalls, 4);           // 3 pages + the empty one
        assert.equal(full.total, 450);
        assert.ok(Array.isArray(full.slim), 'an old page gets the whole list');
        const before = await stored(env);
        assert.equal(before.slim.length, 360);
        assert.equal(before.indoor.length, 90);

        // On Strava since: two new activities (one indoor), a recent one
        // renamed, a recent one deleted, an old one deleted, an old one renamed.
        const acts = strava.acts;
        const recent = acts[440], recentGone = acts[430], old = acts[10], oldGone = acts[20];
        recent.name = 'Renamed';
        old.name = 'Old rename';
        strava.acts = acts.filter(a => a !== recentGone && a !== oldGone);
        strava.acts.push(activity(1001, T0 + 450 * DAY), activity(1002, T0 + 451 * DAY + 60, true));
        strava.listCalls = 0;

        const light = await syncOverStream(env, '?light=1');
        assert.equal(light.type, 'done');
        assert.equal(strava.listCalls, 1, 'one Strava call');
        assert.equal(light.light, true);
        assert.equal(light.slim, undefined, 'no whole list in a light answer');
        assert.equal(light.newActivities, 2);
        assert.equal(light.updated, 1);
        assert.equal(light.removed, 1);
        assert.equal(light.total, 451);              // 450 + 2 − the recent deletion

        const after = await stored(env);
        const ids = new Set([...after.slim, ...after.indoor].map(a => a.i));
        assert.ok(ids.has(1001) && ids.has(1002));
        assert.ok(!ids.has(recentGone.id), 'a deletion inside the page is applied');
        assert.ok(ids.has(oldGone.id), 'an older deletion waits for the full sync');
        assert.equal(after.slim.find(a => a.i === recent.id)?.n ?? after.indoor.find(a => a.i === recent.id)?.n, 'Renamed');
        assert.equal([...after.slim, ...after.indoor].find(a => a.i === old.id).n, `Activity ${old.id}`);
        // Newest first, as a full sync stores them.
        const starts = after.slim.map(a => a.s);
        assert.deepEqual(starts, [...starts].sort((a, b) => b - a));

        const ch = light.changes;
        assert.equal(ch.base, before.syncedAt);
        assert.deepEqual(ch.removed, [recentGone.id]);
        assert.deepEqual(new Set([...ch.slim, ...ch.indoor].map(a => a.i)), new Set([1001, 1002, recent.id]));

        // The page's Full sync reads every page and still answers with changes.
        strava.listCalls = 0;
        const fullByHand = await syncOverStream(env, '?light=1&full=1');
        assert.equal(strava.listCalls, 4);
        assert.equal(fullByHand.slim, undefined);
        assert.equal(fullByHand.light, undefined);
        assert.ok(fullByHand.changes.removed.includes(oldGone.id), 'a full sync applies older deletions');
        // So does the nightly one, catching the older edits.
        const night = await syncOverStream(env);
        const final = await stored(env);
        assert.equal(final.total, 450);
        assert.ok(![...final.slim, ...final.indoor].some(a => a.i === oldGone.id));
        assert.equal([...final.slim, ...final.indoor].find(a => a.i === old.id).n, 'Old rename');
        assert.equal(night.removed, 0, 'already applied by the Full sync');
    } finally { restore(); }
});

test('light sync with nothing stored runs a full sync; a short newest page covers everything', async () => {
    const restore = quiet();
    try {
        const env = makeEnv();
        const strava = fakeStrava(makeActivities(120));
        const first = await syncOverStream(env, '?light=1');
        assert.equal(first.type, 'done');
        assert.equal(first.light, undefined, 'full sync when empty');
        assert.equal(first.total, 120);
        // Deleting the oldest activity shows up in a light sync when the
        // whole list fits on one page.
        strava.acts = strava.acts.slice(1);
        const second = await syncOverStream(env, '?light=1');
        assert.equal(second.light, true);
        assert.deepEqual(second.changes.removed, [1]);
        assert.equal(second.total, 119);
    } finally { restore(); }
});

// A Durable Object state stand-in: storage + one alarm, fired by hand.
function fakeState() {
    const m = new Map();
    let alarm = null;
    return {
        storage: {
            async get(k) { return m.get(k); },
            async put(k, v) { m.set(k, structuredClone(v)); },
            async getAlarm() { return alarm; },
            async setAlarm(t) { alarm = t; },
            async deleteAlarm() { alarm = null; },
        },
        takeAlarm() { const a = alarm; alarm = null; return a; },
    };
}

test('SyncRunner answers the page before the hunters, and queues a sync asked for meanwhile', async () => {
    const restore = quiet();
    try {
        const env = makeEnv();
        const strava = fakeStrava(makeActivities(50));
        const state = fakeState();
        const runner = new SyncRunner(state, env);

        // First sync (full, nothing stored).
        let res = await runner.fetch(new Request('https://sync-runner/sync?light=1', { method: 'POST' }));
        state.takeAlarm();
        await runner.alarm();
        let lines = await readStream(res);
        assert.equal(lines.at(-1).type, 'done');

        // Hold the hunter step: the boundary-file fetch waits on `gate`.
        let open;
        const gate = new Promise(r => { open = r; });
        const stravaFetch = globalThis.fetch;
        globalThis.fetch = async (input, init) => {
            const url = new URL(typeof input === 'string' ? input : input.url);
            if (url.hostname !== 'www.strava.com') { await gate; return new Response('', { status: 404 }); }
            return stravaFetch(input, init);
        };
        strava.acts.push(activity(500, T0 + 60 * DAY));

        res = await runner.fetch(new Request('https://sync-runner/sync?light=1', { method: 'POST' }));
        state.takeAlarm();
        const running = runner.alarm();
        const reader = res.body.getReader();
        let text = '';
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            text += new TextDecoder().decode(value);
        }
        lines = text.trim().split('\n').map(l => JSON.parse(l));
        const done = lines.find(l => l.type === 'done');
        assert.ok(done, 'stream ended with done while the hunters still run');
        assert.equal(done.newActivities, 1);
        assert.equal(runner.finishing, true);

        // Status says nothing is running; a join gets the finished outcome.
        const status = await (await runner.fetch(new Request('https://sync-runner/status'))).json();
        assert.equal(status.running, false);
        assert.equal(status.state, 'done');
        const joined = await readStream(await runner.fetch(new Request('https://sync-runner/sync?join=1&light=1', { method: 'POST' })));
        assert.equal(joined[0].type, 'idle');

        // A new Sync now meanwhile waits for this run, then runs.
        const queued = runner.fetch(new Request('https://sync-runner/sync?light=1', { method: 'POST' }));
        const queuedRes = await queued;
        open();
        await running;
        assert.ok(state.takeAlarm(), 'the queued sync is set to run');
        await runner.alarm();
        const qLines = await readStream(queuedRes);
        assert.equal(qLines.at(-1).type, 'done');
        assert.equal(qLines.at(-1).light, true);
    } finally { restore(); }
});

// syncedActivities from js/strava.js, run with stand-ins for its globals.
const pageSrc = await readFile(new URL('../js/strava.js', import.meta.url), 'utf8');
const fnSrc = pageSrc.match(/async function syncedActivities\(result\) \{[\s\S]*?\n\}\n/)[0];
function pageApply(state, result) {
    const f = new Function('state', `
        let { lastSyncedAt, currentSlim, currentIndoor, loadFromWorker } = state;
        const dbg = () => {};
        ${fnSrc}
        return syncedActivities;`)(state);
    return f(result);
}

test('the page applies changes to the list it holds, or reloads when they are against another', async () => {
    const slim = [{ i: 3, s: 30, n: 'c' }, { i: 2, s: 20, n: 'b' }, { i: 1, s: 10, n: 'a' }];
    const indoor = [{ i: 9, s: 25 }];
    const base = { lastSyncedAt: 1000, currentSlim: slim, currentIndoor: indoor,
        loadFromWorker: async () => ({ slim: ['fresh'], indoor: [], total: 7, syncedAt: 3000 }) };

    const out = await pageApply(base, { total: 4, syncedAt: 2000, changes: {
        base: 1000, slim: [{ i: 4, s: 40, n: 'd' }, { i: 2, s: 20, n: 'B' }], indoor: [], removed: [1],
    } });
    assert.deepEqual(out.slim.map(a => a.i), [4, 3, 2]);
    assert.equal(out.slim[2].n, 'B');
    assert.deepEqual(out.indoor, indoor);
    assert.equal(out.syncedAt, 2000);

    assert.equal(await pageApply(base, { total: 4, syncedAt: 2000,
        changes: { base: 1000, slim: [], indoor: [], removed: [] } }), null, 'nothing changed');

    const reloaded = await pageApply(base, { total: 4, syncedAt: 2000,
        changes: { base: 999, slim: [], indoor: [], removed: [] } });
    assert.deepEqual(reloaded.slim, ['fresh']);

    const whole = { slim: [1], total: 1 };
    assert.equal(await pageApply(base, whole), whole, 'an answer with the whole list is used as is');
});

// Tests for the Family Timeline API (/family/* in worker.js).
//
//   node --test tests/family-worker.test.mjs      (Node 22.5+, no installs)
//
// worker.js is loaded as-is and given an in-memory SQLite database behind a
// small D1-shaped wrapper (prepare / bind / first / all / run / batch), so the
// real handlers, SQL and validation run. All people here are made up.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const src = await readFile(new URL('../worker.js', import.meta.url), 'utf8');
const worker = (await import(`data:text/javascript;base64,${Buffer.from(src).toString('base64')}`)).default;

const ADMIN_PW = 'test-admin-password';
const SITE = 'https://j-guyy.github.io';

// ── D1 stand-in over node:sqlite ──
class Stmt {
    constructor(db, sql, params = []) { this.db = db; this.sql = sql; this.params = params; }
    bind(...params) { return new Stmt(this.db, this.sql, params.map(p => (p === undefined ? null : p))); }
    get reads() { return /^\s*(SELECT|PRAGMA)/i.test(this.sql) || /\bRETURNING\b/i.test(this.sql); }
    exec() {
        const st = this.db.prepare(this.sql);
        if (this.reads) return { success: true, results: st.all(...this.params), meta: {} };
        const r = st.run(...this.params);
        return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
    async first() { return this.db.prepare(this.sql).get(...this.params) ?? null; }
    async all() { return this.exec(); }
    async run() { return this.exec(); }
}
class FakeD1 {
    constructor() { this.db = new DatabaseSync(':memory:'); }
    prepare(sql) { return new Stmt(this.db, sql); }
    async batch(stmts) {
        this.db.exec('BEGIN');
        try {
            const out = stmts.map(s => s.exec());
            this.db.exec('COMMIT');
            return out;
        } catch (e) {
            this.db.exec('ROLLBACK');
            throw e;
        }
    }
    raw(sql, ...p) { return this.db.prepare(sql).run(...p); }
}

function setup() {
    const d1 = new FakeD1();
    const env = { FAMILY_DB: d1, TRAVEL_PASSWORD: ADMIN_PW };
    let ip = 1;
    const call = async (method, path, { token, body, headers = {}, origin = SITE, from } = {}) => {
        const h = { Origin: origin, 'CF-Connecting-IP': from || `10.0.0.${ip}`, ...headers };
        if (token) h.Authorization = `Bearer ${token}`;
        if (body !== undefined) h['Content-Type'] = 'application/json';
        const res = await worker.fetch(new Request(`https://worker.test${path}`, {
            method, headers: h, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        }), env, {});
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        return { status: res.status, json, headers: res.headers };
    };
    const ownerToken = async () => {
        const r = await call('POST', '/family/owner-login', { headers: { 'X-Admin-Password': ADMIN_PW } });
        assert.equal(r.status, 200);
        return r.json.token;
    };
    return { d1, env, call, ownerToken, nextIp: () => { ip++; } };
}

const SAMPLE = {
    format: 'family-timeline',
    version: 1,
    places: [
        { id: 'millbrook', name: 'Millbrook', region: 'NY', country: 'USA', lat: 41.78, lng: -73.69 },
        { id: 'lakeview', name: 'Lakeview', region: 'VT', country: 'USA', lat: 44.47, lng: -73.21 },
        { id: 'ridgeway', name: 'Ridgeway', region: 'CO', country: 'USA', lat: 39.74, lng: -104.99 },
    ],
    people: [
        {
            id: 'ada', first_name: 'Ada', last_name: 'Example', born: '1937', died: '2015-03-02',
            birth_place_id: 'millbrook', death_place_id: 'lakeview', branch: 'a', bio: 'Made up for tests.',
            parents: [],
            residences: [
                { place_id: 'millbrook', start: '1937' },
                { place_id: 'lakeview', start: '1958-06', note: 'Moved for work' },
            ],
            trips: [{ place_id: 'ridgeway', start: '1955-12', end: '1956-03', title: 'Winter away' }],
            events: [{ date: '1955-06', type: 'graduated', title: 'Graduated from high school' }],
        },
        {
            id: 'ben', first_name: 'Ben', last_name: 'Example', nickname: 'Benny', born: '1962-03-14',
            birth_place_id: 'lakeview', branch: 'a', color: '#1a2b3c',
            parents: ['ada'],
            residences: [{ place_id: 'lakeview', start: '1962-03-14' }, { place_id: 'ridgeway', start: '1990' }],
            trips: [],
            events: [{ date: '1990', type: 'job', title: 'New job', place_id: 'ridgeway', story: 'A sentence or two.' }],
        },
    ],
};

const withoutUpdated = ({ updated, ...rest }) => rest;

test('every data and owner endpoint refuses a request with no token', async () => {
    const { call } = setup();
    const endpoints = [
        ['GET', '/family/me'], ['POST', '/family/logout'], ['GET', '/family/all'], ['GET', '/family/export'],
        ['POST', '/family/import'], ['GET', '/family/snapshots'], ['POST', '/family/restore'],
        ['GET', '/family/access'], ['POST', '/family/invite'], ['POST', '/family/new-link'],
        ['POST', '/family/revoke'], ['POST', '/family/request/dismiss'], ['GET', '/family/nope'],
    ];
    for (const [method, path] of endpoints) {
        const r = await call(method, path, { body: method === 'POST' ? {} : undefined });
        assert.equal(r.status, 401, `${method} ${path}`);
        const bad = await call(method, path, { token: 'x'.repeat(43), body: method === 'POST' ? {} : undefined });
        assert.equal(bad.status, 401, `${method} ${path} with a made-up token`);
    }
    // The admin password alone is not a session.
    const pw = await call('GET', '/family/all', { headers: { 'X-Admin-Password': ADMIN_PW } });
    assert.equal(pw.status, 401);
});

test('owner login, wrong password, and the shared rate limit', async () => {
    const { call } = setup();
    const wrong = await call('POST', '/family/owner-login', { headers: { 'X-Admin-Password': 'nope' }, from: '1.1.1.1' });
    assert.equal(wrong.status, 401);
    for (let i = 0; i < 9; i++) {
        await call('POST', '/auth/check', { headers: { 'X-Admin-Password': 'nope' }, from: '1.1.1.1' });
    }
    const blocked = await call('POST', '/family/owner-login', { headers: { 'X-Admin-Password': ADMIN_PW }, from: '1.1.1.1' });
    assert.equal(blocked.status, 429, 'ten failures across both endpoints block the IP');
    const check = await call('POST', '/auth/check', { headers: { 'X-Admin-Password': ADMIN_PW }, from: '1.1.1.1' });
    assert.equal(check.status, 429);
    const other = await call('POST', '/family/owner-login', { headers: { 'X-Admin-Password': ADMIN_PW }, from: '2.2.2.2' });
    assert.equal(other.status, 200);
    assert.equal(other.json.role, 'owner');
    const me = await call('GET', '/family/me', { token: other.json.token });
    assert.deepEqual(me.json, { name: 'Owner', role: 'owner' });
});

test('/auth/check still works without FAMILY_DB', async () => {
    const env = { TRAVEL_PASSWORD: ADMIN_PW };
    const ok = await worker.fetch(new Request('https://worker.test/auth/check', { method: 'POST', headers: { 'X-Admin-Password': ADMIN_PW } }), env, {});
    assert.equal(ok.status, 200);
    const no = await worker.fetch(new Request('https://worker.test/auth/check', { method: 'POST', headers: { 'X-Admin-Password': 'x' } }), env, {});
    assert.equal(no.status, 401);
    const fam = await worker.fetch(new Request('https://worker.test/family/all'), env, {});
    assert.equal(fam.status, 503);
});

test('invite links: redeem once, view only, revoke, new link, expiry', async () => {
    const { call, ownerToken, d1 } = setup();
    const owner = await ownerToken();
    const inv = await call('POST', '/family/invite', { token: owner, body: { name: 'Test Relative' } });
    assert.equal(inv.status, 200);
    assert.match(inv.json.invite, /^[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/);

    const r1 = await call('POST', '/family/redeem', { body: { invite: inv.json.invite } });
    assert.equal(r1.status, 200);
    assert.equal(r1.json.name, 'Test Relative');
    const viewer = r1.json.token;

    const again = await call('POST', '/family/redeem', { body: { invite: inv.json.invite } });
    assert.equal(again.status, 401, 'a link works once');
    assert.deepEqual(again.json, { error: 'invalid_link' });

    assert.equal((await call('GET', '/family/all', { token: viewer })).status, 200);
    for (const [m, p] of [['GET', '/family/export'], ['POST', '/family/import'], ['GET', '/family/access'],
        ['POST', '/family/invite'], ['GET', '/family/snapshots'], ['POST', '/family/restore']]) {
        assert.equal((await call(m, p, { token: viewer, body: m === 'POST' ? {} : undefined })).status, 403, `${m} ${p}`);
    }

    const list = await call('GET', '/family/access', { token: owner });
    const person = list.json.people.find(p => p.id === inv.json.id);
    assert.equal(person.sessions, 1);
    assert.equal(person.linkPending, false);

    await call('POST', '/family/revoke', { token: owner, body: { id: inv.json.id } });
    assert.equal((await call('GET', '/family/all', { token: viewer })).status, 401, 'revoke ends sessions');

    const fresh = await call('POST', '/family/new-link', { token: owner, body: { id: inv.json.id } });
    const r2 = await call('POST', '/family/redeem', { body: { invite: fresh.json.invite } });
    assert.equal(r2.status, 200);

    const late = await call('POST', '/family/new-link', { token: owner, body: { id: inv.json.id } });
    d1.raw('UPDATE access SET invite_expires = 1 WHERE id = ?', inv.json.id);
    assert.equal((await call('POST', '/family/redeem', { body: { invite: late.json.invite } })).status, 401, 'expired');

    // Unknown id and malformed links get the same answer.
    const unknown = await call('POST', '/family/redeem', { body: { invite: `0123456789abcdef.${'a'.repeat(43)}` } });
    const junk = await call('POST', '/family/redeem', { body: { invite: 'hello' } });
    assert.deepEqual([unknown.status, unknown.json], [401, { error: 'invalid_link' }]);
    assert.deepEqual([junk.status, junk.json], [401, { error: 'invalid_link' }]);
});

test('redeem is rate-limited per IP', async () => {
    const { call } = setup();
    for (let i = 0; i < 10; i++) {
        const r = await call('POST', '/family/redeem', { body: { invite: 'bad' }, from: '3.3.3.3' });
        assert.equal(r.status, 401);
    }
    assert.equal((await call('POST', '/family/redeem', { body: { invite: 'bad' }, from: '3.3.3.3' })).status, 429);
});

test('sessions end after 180 days unused', async () => {
    const { call, ownerToken, d1 } = setup();
    const owner = await ownerToken();
    d1.raw('UPDATE sessions SET last_used = ?', Math.floor(Date.now() / 1000) - 181 * 86400);
    assert.equal((await call('GET', '/family/me', { token: owner })).status, 401);
});

test('import, export round trip, snapshots and restore', async () => {
    const { call, ownerToken } = setup();
    const owner = await ownerToken();
    const empty = await call('GET', '/family/all', { token: owner });
    assert.deepEqual(empty.json.people, []);

    const imp = await call('POST', '/family/import', { token: owner, body: SAMPLE });
    assert.equal(imp.status, 200, JSON.stringify(imp.json));
    assert.deepEqual(imp.json.summary, { people: 2, places: 3, residences: 4, trips: 1, events: 2 });

    const exp = await call('GET', '/family/export', { token: owner });
    assert.match(exp.headers.get('Content-Disposition'), /attachment; filename="family-\d{4}-\d{2}-\d{2}\.json"/);
    assert.deepEqual(withoutUpdated(exp.json), SAMPLE, 'an exported file matches what was imported');

    // Re-importing the export changes nothing and keeps a snapshot.
    assert.equal((await call('POST', '/family/import', { token: owner, body: exp.json })).status, 200);
    const changed = structuredClone(SAMPLE);
    changed.people[1].first_name = 'Benjamin';
    assert.equal((await call('POST', '/family/import', { token: owner, body: changed })).status, 200);

    const snaps = await call('GET', '/family/snapshots', { token: owner });
    assert.equal(snaps.json.snapshots.length, 2);
    assert.equal(snaps.json.snapshots[0].reason, 'before import');

    const restore = await call('POST', '/family/restore', { token: owner, body: { id: snaps.json.snapshots[0].id } });
    assert.equal(restore.status, 200);
    const after = await call('GET', '/family/all', { token: owner });
    assert.equal(after.json.people[1].first_name, 'Ben');
    const snaps2 = await call('GET', '/family/snapshots', { token: owner });
    assert.equal(snaps2.json.snapshots[0].reason, 'before restore');
});

test('"me" (whose point of view labels take) round-trips, clears, and must name a person', async () => {
    const { call, ownerToken } = setup();
    const owner = await ownerToken();
    const withMe = { ...structuredClone(SAMPLE), me: SAMPLE.people[1].id };
    assert.equal((await call('POST', '/family/import', { token: owner, body: withMe })).status, 200);
    assert.equal((await call('GET', '/family/export', { token: owner })).json.me, SAMPLE.people[1].id);
    assert.equal((await call('GET', '/family/all', { token: owner })).json.me, SAMPLE.people[1].id);

    assert.equal((await call('POST', '/family/import', { token: owner, body: SAMPLE })).status, 200);
    assert.equal((await call('GET', '/family/export', { token: owner })).json.me, undefined, 'a file without me clears it');

    const bad = await call('POST', '/family/import', { token: owner, body: { ...structuredClone(SAMPLE), me: 'nobody' } });
    assert.equal(bad.status, 400);
    assert.ok(bad.json.problems.some(p => p.startsWith('me:')), JSON.stringify(bad.json));
});

test('gender: optional, round-trips, rejects other values, and is added to an older people table', async () => {
    const { d1, call, ownerToken } = setup();
    // The live database was created before the column existed.
    d1.db.exec(`CREATE TABLE people (
        id TEXT PRIMARY KEY, first_name TEXT NOT NULL, last_name TEXT, nickname TEXT,
        born TEXT NOT NULL, died TEXT, birth_place_id TEXT, death_place_id TEXT,
        branch TEXT, color TEXT, bio TEXT, sort INTEGER NOT NULL)`);
    const owner = await ownerToken();
    const withGender = structuredClone(SAMPLE);
    withGender.people[0].gender = 'female';
    withGender.people[1].gender = 'male';
    assert.equal((await call('POST', '/family/import', { token: owner, body: withGender })).status, 200);
    const exp = (await call('GET', '/family/export', { token: owner })).json;
    assert.deepEqual(exp.people.map(p => p.gender), ['female', 'male']);
    assert.deepEqual(withoutUpdated(exp), withGender, 'an export with genders matches the import');

    const bad = structuredClone(SAMPLE);
    bad.people[0].gender = 'F';
    const r = await call('POST', '/family/import', { token: owner, body: bad });
    assert.equal(r.status, 400);
    assert.ok(r.json.problems.some(p => p.includes('gender must be')), JSON.stringify(r.json));
});

test('import never touches access', async () => {
    const { call, ownerToken } = setup();
    const owner = await ownerToken();
    const inv = await call('POST', '/family/invite', { token: owner, body: { name: 'Keeps Access' } });
    const viewer = (await call('POST', '/family/redeem', { body: { invite: inv.json.invite } })).json.token;
    await call('POST', '/family/import', { token: owner, body: SAMPLE });
    await call('POST', '/family/import', { token: owner, body: SAMPLE });
    const all = await call('GET', '/family/all', { token: viewer });
    assert.equal(all.status, 200);
    assert.equal(all.json.people.length, 2);
});

test('only the newest 10 snapshots are kept', async () => {
    const { call, ownerToken } = setup();
    const owner = await ownerToken();
    for (let i = 0; i < 13; i++) await call('POST', '/family/import', { token: owner, body: SAMPLE });
    const snaps = await call('GET', '/family/snapshots', { token: owner });
    assert.equal(snaps.json.snapshots.length, 10);
});

test('import rejects a bad file and leaves the data alone', async () => {
    const { call, ownerToken } = setup();
    const owner = await ownerToken();
    await call('POST', '/family/import', { token: owner, body: SAMPLE });

    const bad = structuredClone(SAMPLE);
    bad.people[0].residences.push({ place_id: 'nowhere', start: '1930' });         // unknown place, before birth
    bad.people[0].trips.push({ place_id: 'ridgeway', start: '1960' });             // trip with no end
    bad.people[1].events.push({ date: '1962', type: 'born', title: 'Born' });      // births come from born
    bad.people[1].events.push({ date: '2020-02-30', type: 'job', title: 'Bad day' });
    bad.people[0].parents = ['ben'];                                              // ada ↔ ben cycle
    bad.people.push({ id: 'ada', first_name: 'Dup', born: '1990' });               // duplicate id
    const r = await call('POST', '/family/import', { token: owner, body: bad });
    assert.equal(r.status, 400);
    const problems = r.json.problems.join('\n');
    for (const needle of ['"nowhere" is not in places', 'before birth', 'a trip needs an end',
        'births and deaths come from born / died', 'date must be', 'own ancestor', 'duplicate id']) {
        assert.ok(problems.includes(needle), `expected a problem mentioning: ${needle}\n${problems}`);
    }
    const still = await call('GET', '/family/all', { token: owner });
    assert.deepEqual(withoutUpdated(still.json), SAMPLE);

    // A bare year never disagrees with a month in the same year.
    const ok = structuredClone(SAMPLE);
    ok.people[1].born = '1962';
    ok.people[1].residences[0].start = '1962-01';
    assert.equal((await call('POST', '/family/import', { token: owner, body: ok })).status, 200);

    const wrongFormat = await call('POST', '/family/import', { token: owner, body: { people: [] } });
    assert.equal(wrongFormat.status, 400);
    const notJson = await call('POST', '/family/import', { token: owner, body: '{nope' });
    assert.equal(notJson.status, 400);
});

test('request a new link: always ok, listed for the owner, dismissable, rate-limited', async () => {
    const { call, ownerToken } = setup();
    const owner = await ownerToken();
    const r = await call('POST', '/family/request', { body: { name: 'Someone', note: 'New phone' }, from: '4.4.4.4' });
    assert.deepEqual([r.status, r.json], [200, { ok: true }]);
    const list = await call('GET', '/family/access', { token: owner });
    assert.equal(list.json.requests.length, 1);
    assert.equal(list.json.requests[0].note, 'New phone');
    await call('POST', '/family/request/dismiss', { token: owner, body: { id: list.json.requests[0].id } });
    assert.equal((await call('GET', '/family/access', { token: owner })).json.requests.length, 0);
    for (let i = 0; i < 4; i++) await call('POST', '/family/request', { body: { name: 'X' }, from: '4.4.4.4' });
    assert.equal((await call('POST', '/family/request', { body: { name: 'X' }, from: '4.4.4.4' })).status, 429);
});

test('headers: CORS for the site and localhost only, never cached', async () => {
    const { call } = setup();
    const site = await call('GET', '/family/all');
    assert.equal(site.headers.get('Access-Control-Allow-Origin'), SITE);
    assert.equal(site.headers.get('Cache-Control'), 'no-store');
    assert.equal(site.headers.get('Referrer-Policy'), 'no-referrer');
    assert.equal(site.headers.get('Vary'), 'Origin');
    const local = await call('GET', '/family/all', { origin: 'http://localhost:8000' });
    assert.equal(local.headers.get('Access-Control-Allow-Origin'), 'http://localhost:8000');
    const evil = await call('GET', '/family/all', { origin: 'https://example.com' });
    assert.equal(evil.headers.get('Access-Control-Allow-Origin'), null);
    const pre = await worker.fetch(new Request('https://worker.test/family/all', {
        method: 'OPTIONS', headers: { Origin: SITE, 'Access-Control-Request-Headers': 'authorization' },
    }), { FAMILY_DB: new FakeD1(), TRAVEL_PASSWORD: ADMIN_PW }, {});
    assert.equal(pre.status, 204);
    assert.match(pre.headers.get('Access-Control-Allow-Headers'), /Authorization/);
});

test('family/sample.json (the demo data) imports cleanly', async () => {
    const { call, ownerToken } = setup();
    const owner = await ownerToken();
    const sample = JSON.parse(await readFile(new URL('../family/sample.json', import.meta.url), 'utf8'));
    const r = await call('POST', '/family/import', { token: owner, body: sample });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.summary.people, sample.people.length);
});

test('user-worker.js never forwards /family', async () => {
    const userSrc = await readFile(new URL('../user-worker.js', import.meta.url), 'utf8');
    assert.match(userSrc, /rest === '\/family' \|\| rest\.startsWith\('\/family\/'\)/);
    assert.match(userSrc, /FAMILY_DB: undefined/);
});

// Family Timeline page (/family/): sign-in gate, owner Family Access panel,
// Import / Export, and the time-slider map.
//
// Private: every byte of family data comes from the worker's /family/* API
// behind a session (see "Family Timeline" in worker.js). This file holds no
// names, dates or places. /family/?demo loads /family/sample.json (made-up
// people) with no sign-in, for testing. On localhost, ?worker=<url> points
// the page at a `wrangler dev` worker.

(() => {
    'use strict';

    // ── Settings ────────────────────────────────────────────────────────────
    const PROD_WORKER = 'https://strava-worker.justinguyette.workers.dev';
    const params = new URLSearchParams(location.search);
    const isLocal = ['localhost', '127.0.0.1'].includes(location.hostname);
    const WORKER = (isLocal && params.get('worker')) || PROD_WORKER;
    const DEMO = params.has('demo');
    const SESSION_KEY = 'family_session';        // localStorage: { token, name, role }
    const INVITE_KEY = 'family_invite';          // sessionStorage: invite waiting for its Sign in tap
    const ADMIN_PW_KEY = 'strava_admin_pw';      // the site-wide owner login (js/strava.js, js/travel-api.js)
    const NAME_ZOOM = 6;                         // first names show from this zoom
    const CENTER_LNG = -98;   // the map is one world centred on the US (Europe right, Asia left)
    const GLIDE_MS = 450;
    const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

    // Hue ranges per branch key (data uses short keys, never names):
    // a = one side (blues: navy → sky → teal), b = the other (reds: crimson →
    // coral → rose), ab = where they meet (purples). Shape repeats the branch
    // so colour is never the only cue.
    const BRANCH_STYLES = {
        a:  { from: 228, to: 178, shape: 'circle' },
        b:  { from: 345, to: 375, shape: 'square' },
        ab: { from: 255, to: 300, shape: 'diamond' },
    };
    const EXTRA_STYLES = [
        { from: 95, to: 150, shape: 'circle' },
        { from: 28, to: 55, shape: 'square' },
    ];
    const BRANCH_ORDER = ['a', 'b', 'ab'];

    const $ = (id) => document.getElementById(id);
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    // ── Session + API ───────────────────────────────────────────────────────
    let session = null;
    try { session = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch { session = null; }

    function saveSession(s) {
        session = s;
        if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s));
        else localStorage.removeItem(SESSION_KEY);
    }

    async function api(method, path, { body, headers = {}, auth = true } = {}) {
        const h = { ...headers };
        if (auth && session?.token) h.Authorization = `Bearer ${session.token}`;
        if (body !== undefined) h['Content-Type'] = 'application/json';
        const res = await fetch(WORKER + path, {
            method, headers: h, cache: 'no-store', referrerPolicy: 'no-referrer',
            body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        });
        let json = null;
        try { json = await res.json(); } catch { /* empty */ }
        if (res.status === 401 && auth && session) {
            saveSession(null);
            showGate('signin', 'You were signed out. Sign in with a new link from Justin.');
            throw new Error('signed out');
        }
        return { status: res.status, ok: res.ok, json };
    }

    // ── Boot ────────────────────────────────────────────────────────────────
    // An invite in the URL is moved out of it at once, so it never stays in
    // the address bar, history or a Referer; it waits in sessionStorage for
    // the Sign in tap (opening the link never uses it up).
    const inviteParam = params.get('invite');
    if (inviteParam) {
        sessionStorage.setItem(INVITE_KEY, inviteParam);
        params.delete('invite');
        const q = params.toString();
        history.replaceState(null, '', location.pathname + (q ? `?${q}` : '') + location.hash);
    }

    document.addEventListener('DOMContentLoaded', boot);

    async function boot() {
        wireGate();
        if (DEMO) {
            const res = await fetch('/family/sample.json', { cache: 'no-store' });
            showMain(await res.json(), { demo: true });
            return;
        }
        if (session?.token) {
            try {
                const me = await api('GET', '/family/me');
                if (me.ok) {
                    sessionStorage.removeItem(INVITE_KEY);
                    session = { ...session, name: me.json.name, role: me.json.role };
                    return await loadAndShow();
                }
            } catch { return; }
        }
        if (sessionStorage.getItem(INVITE_KEY)) return showGate('invite');
        // The site-wide owner login, if this browser has it.
        const pw = localStorage.getItem(ADMIN_PW_KEY);
        if (pw && await ownerLogin(pw, { quiet: true })) return;
        showGate('signin');
    }

    async function loadAndShow() {
        const all = await api('GET', '/family/all');
        if (!all.ok) return showGate('signin', 'The map could not load. Try again later.');
        showMain(all.json, { demo: false });
        if (session.role === 'owner') initAdmin();
    }

    // ── Gate ────────────────────────────────────────────────────────────────
    function showGate(mode, message) {
        $('fam-main').hidden = true;
        $('fam-admin').hidden = true;
        $('fam-gate').hidden = false;
        $('fam-gate-invite').hidden = mode !== 'invite';
        $('fam-gate-signin').hidden = mode === 'invite';
        const err = $('fam-gate-error');
        err.hidden = !message;
        err.textContent = message || '';
    }

    function wireGate() {
        $('fam-redeem').addEventListener('click', async () => {
            const invite = sessionStorage.getItem(INVITE_KEY);
            if (!invite) return showGate('signin');
            $('fam-redeem').disabled = true;
            const r = await api('POST', '/family/redeem', { body: { invite }, auth: false }).catch(() => null);
            $('fam-redeem').disabled = false;
            if (r?.ok) {
                sessionStorage.removeItem(INVITE_KEY);
                saveSession({ token: r.json.token, name: r.json.name, role: r.json.role });
                $('fam-gate').hidden = true;
                return loadAndShow();
            }
            sessionStorage.removeItem(INVITE_KEY);
            $('fam-request').open = true;
            showGate('signin', r?.status === 429
                ? 'Too many tries from this network. Wait 15 minutes and try again.'
                : 'This link has already been used or has expired. Ask Justin for a new one.');
        });

        $('fam-request-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const f = new FormData(e.target);
            const r = await api('POST', '/family/request', { body: { name: f.get('name'), note: f.get('note') }, auth: false }).catch(() => null);
            if (r?.ok) {
                e.target.hidden = true;
                $('fam-request-ok').hidden = false;
            } else {
                showGate('signin', r?.status === 429 ? 'Too many requests. Try again in an hour.' : 'The request could not be sent. Try again later.');
            }
        });

        $('fam-owner-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const pw = new FormData(e.target).get('pw');
            if (!(await ownerLogin(pw))) return;
            e.target.reset();
        });

        $('fam-signout').addEventListener('click', async () => {
            if (session) await api('POST', '/family/logout').catch(() => null);
            saveSession(null);
            location.href = location.pathname;
        });
    }

    async function ownerLogin(pw, { quiet = false } = {}) {
        const r = await api('POST', '/family/owner-login', { headers: { 'X-Admin-Password': pw }, auth: false }).catch(() => null);
        if (r?.ok) {
            saveSession({ token: r.json.token, name: r.json.name, role: r.json.role });
            $('fam-gate').hidden = true;
            await loadAndShow();
            return true;
        }
        if (!quiet) showGate('signin', r?.status === 429 ? 'Too many tries. Wait 15 minutes.' : 'Wrong password.');
        return false;
    }

    // ── Dates ───────────────────────────────────────────────────────────────
    // "1962" / "1962-06" / "1962-06-15" → { first, last } day strings, the
    // same reading as the worker's familyDateRange().
    function dateRange(s) {
        const m = typeof s === 'string' ? s.match(/^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/) : null;
        if (!m) return null;
        const y = m[1];
        if (m[3]) return { first: s, last: s };
        if (m[2]) {
            const days = new Date(Date.UTC(+y, +m[2], 0)).getUTCDate();
            return { first: `${y}-${m[2]}-01`, last: `${y}-${m[2]}-${String(days).padStart(2, '0')}` };
        }
        return { first: `${y}-01-01`, last: `${y}-12-31` };
    }

    const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    function showDate(s) {
        const m = String(s || '').match(/^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/);
        if (!m) return '';
        if (m[3]) return `${+m[3]} ${MONTHS[+m[2] - 1]} ${m[1]}`;
        if (m[2]) return `${MONTHS[+m[2] - 1]} ${m[1]}`;
        return m[1];
    }

    // ── Model ───────────────────────────────────────────────────────────────
    let model = null;   // { places, people, steps, startYear }

    function buildModel(data) {
        // One continuous world centred on the US: every place's longitude is moved
        // into CENTER_LNG ± 180, so Europe sits to the right and Asia / the Pacific to
        // the left, and nothing wraps round to the other side of the map.
        const places = new Map((data.places || []).map(p => [p.id, { ...p, lng: toView(p.lng) }]));
        const people = (data.people || []).map(p => ({
            ...p,
            bornR: dateRange(p.born),
            diedR: p.died ? dateRange(p.died) : null,
            res: (p.residences || []).map((r, i) => ({ ...r, s: dateRange(r.start), i })),
            trips: (p.trips || []).map((t, i) => ({ ...t, s: dateRange(t.start), e: dateRange(t.end), i })),
        })).filter(p => p.bornR);
        const byId = new Map(people.map(p => [p.id, p]));

        // Months from January of the earliest birth year to this month.
        const now = new Date();
        const startYear = people.length
            ? Math.min(...people.map(p => +p.bornR.first.slice(0, 4)))
            : now.getUTCFullYear() - 1;
        const steps = [];
        for (let y = startYear, mo = 1; y < now.getUTCFullYear() || (y === now.getUTCFullYear() && mo <= now.getUTCMonth() + 1); mo++) {
            if (mo > 12) { mo = 1; y++; }
            const mm = String(mo).padStart(2, '0');
            const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
            steps.push({ y, mo, first: `${y}-${mm}-01`, last: `${y}-${mm}-${days}`, key: `${y}-${mm}` });
        }
        const stepOf = (day) => {
            const y = +day.slice(0, 4), mo = +day.slice(5, 7);
            return Math.max(0, Math.min(steps.length - 1, (y - startYear) * 12 + mo - 1));
        };

        for (const p of people) {
            p.birthStep = stepOf(p.bornR.first);
            p.deathStep = p.diedR ? stepOf(p.diedR.first) : null;
            // Where the pin is in each month of the life, kept as the months
            // it changes place: that is the pin's path and its trail.
            p.path = [];
            const end = p.deathStep ?? steps.length - 1;
            for (let i = p.birthStep; i <= end; i++) {
                const place = placeAt(p, steps[i]);
                if (place && place !== p.path[p.path.length - 1]?.place) p.path.push({ i, place });
            }
            p.deathPlace = p.death_place_id || p.path[p.path.length - 1]?.place || null;
            p.parentsIn = (p.parents || []).map(id => byId.get(id)).filter(Boolean);
        }
        assignColours(people);
        const me = byId.get(data.me) || null;
        for (const p of people) p.relation = me ? relationTo(me, p, byId) : '';
        const stories = buildStories(people, places, stepOf, steps.length - 1);
        const storiesAt = new Map();     // step → the stories that start in that month (Play's captions)
        for (const s of stories) {
            if (!storiesAt.has(s.from)) storiesAt.set(s.from, []);
            storiesAt.get(s.from).push(s);
        }
        return { places, people, byId, steps, startYear, stepOf, updated: data.updated, me, stories, storiesAt };
    }

    // ── Stories: every dated moment of every life, in one list ──────────────
    // Feeds the life timeline, the "around this year" list, the card's
    // "this year" lines and Play's captions. Each entry spans steps [from, to]:
    // a home until the next one, a trip for its length, an event for a year.
    const EVENT_TITLES = {
        school: 'Started school', graduated: 'Graduated', military: 'Military service', married: 'Married',
        job: 'New job', child_born: 'A child was born', retired: 'Retired', other: '',
    };
    const CAPTION_KINDS = new Set(['born', 'move', 'trip', 'event', 'died']);

    function buildStories(people, places, stepOf, lastStep) {
        const at = (id) => placeLabel(places.get(id));
        const out = [];
        for (const p of people) {
            const end = p.deathStep ?? lastStep;
            const first = p.first_name || p.fullName;
            out.push({
                p, kind: 'born', date: p.born, from: p.birthStep, to: Math.min(end, p.birthStep + 11), place: p.birth_place_id,
                title: `Born${p.birth_place_id ? ` in ${at(p.birth_place_id)}` : ''}`,
                line: `${first} is born${p.birth_place_id ? ` in ${at(p.birth_place_id)}` : ''}`,
            });
            const homes = p.res.filter(r => r.s).slice().sort((x, y) => (x.s.first < y.s.first ? -1 : x.s.first > y.s.first ? 1 : x.i - y.i));
            homes.forEach((r, k) => {
                const from = stepOf(r.s.first);
                const next = homes[k + 1];
                const to = r.end ? Math.min(end, stepOf(dateRange(r.end)?.last || r.s.last)) : next ? Math.max(from, stepOf(next.s.first) - 1) : end;
                // A first home that is the birthplace isn't a move.
                const isBirthHome = from <= p.birthStep && r.place_id === p.birth_place_id;
                out.push({
                    p, kind: isBirthHome ? 'home' : 'move', date: r.start, end: r.end, from: Math.max(from, p.birthStep), to, place: r.place_id,
                    note: r.note, title: `${isBirthHome ? 'Lived in' : 'Moved to'} ${at(r.place_id)}`,
                    line: `${first} moves to ${at(r.place_id)}`,
                });
            });
            for (const t of p.trips) {
                if (!t.s) continue;
                // "A year in London" needs no ", in London, England" after it.
                const named = t.title && places.get(t.place_id)?.name && t.title.includes(places.get(t.place_id).name);
                const where = named ? '' : ` in ${at(t.place_id)}`;
                out.push({
                    p, kind: 'trip', date: t.start, end: t.end, from: stepOf(t.s.first), to: t.e ? stepOf(t.e.last) : stepOf(t.s.last), place: t.place_id,
                    note: t.note, label: t.title || 'Away', title: `${t.title || 'Away'}${where}`,
                    line: `${first}: ${t.title ? `${t.title.charAt(0).toLowerCase()}${t.title.slice(1)}` : 'away'}${where}`,
                });
            }
            for (const e of p.events || []) {
                const r = dateRange(e.date);
                if (!r) continue;
                const title = e.title || EVENT_TITLES[e.type] || 'Event';
                out.push({
                    p, kind: 'event', type: e.type, date: e.date, from: stepOf(r.first), to: Math.min(lastStep, stepOf(r.first) + 11), place: e.place_id,
                    note: e.story, title: `${title}${e.place_id ? `, ${at(e.place_id)}` : ''}`,
                    line: `${first}: ${title.charAt(0).toLowerCase()}${title.slice(1)}${e.place_id ? ` in ${at(e.place_id)}` : ''}`,
                });
            }
            if (p.diedR) {
                out.push({
                    p, kind: 'died', date: p.died, from: p.deathStep, to: Math.min(lastStep, p.deathStep + 11), place: p.deathPlace,
                    title: `Died${p.deathPlace ? ` in ${at(p.deathPlace)}` : ''}`,
                    line: `${first} dies${p.deathPlace ? ` in ${at(p.deathPlace)}` : ''}`,
                });
            }
        }
        out.sort((a, b) => a.from - b.from || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        return out;
    }

    // ── Relationship to "me" (the file's top-level "me"), from the parent links ─
    // A person's optional "gender" (female | male) picks "Grandma" / "Grandpa",
    // "Aunt" / "Uncle"…; without it (or "nonbinary") the word is neutral
    // ("Grandparent", "Aunt or uncle"). Someone who shares a child with a
    // relative but no ancestor (an aunt's husband) is "<relative>'s partner".
    function ancestorsOf(p) {
        const depth = new Map([[p.id, 0]]);
        let frontier = [p];
        for (let d = 1; frontier.length && d < 12; d++) {
            const next = [];
            for (const x of frontier) for (const par of x.parentsIn) if (!depth.has(par.id)) { depth.set(par.id, d); next.push(par); }
            frontier = next;
        }
        return depth;
    }

    function bloodRelation(me, p) {
        if (p === me) return 'You';
        const mine = ancestorsOf(me), theirs = ancestorsOf(p);
        let best = null;
        for (const [id, u] of mine) {
            const d = theirs.get(id);
            if (d !== undefined && (!best || u + d < best.u + best.d)) best = { u, d };
        }
        return best ? kinTerm(best.u, best.d, p.gender) : '';
    }

    function relationTo(me, p, byId) {
        const blood = bloodRelation(me, p);
        if (blood) return blood;
        // Married in: shares a child with a blood relative.
        for (const c of byId.values()) {
            if (!c.parentsIn.includes(p)) continue;
            const other = c.parentsIn.find(x => x !== p);
            if (other === me) return 'Your partner';
            if (other && bloodRelation(me, other)) return `${other.first_name || other.fullName}'s partner`;
        }
        return '';
    }

    // u = generations up from me to the shared ancestor, d = down from it to them;
    // g = their gender ("female" | "male"; anything else keeps the neutral word).
    function kinTerm(u, d, g) {
        const great = (n) => (n <= 0 ? '' : n === 1 ? 'great-' : n === 2 ? 'great-great-' : `${n}× great-`);
        const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
        const w = (female, male, neutral) => (g === 'female' ? female : g === 'male' ? male : neutral);
        if (d === 0) return cap(u === 1 ? w('mom', 'dad', 'parent') : `${great(u - 2)}${w('grandma', 'grandpa', 'grandparent')}`);
        if (u === 0) return cap(d === 1 ? w('daughter', 'son', 'child') : `${great(d - 2)}${w('granddaughter', 'grandson', 'grandchild')}`);
        if (u === 1 && d === 1) return w('Sister', 'Brother', 'Sibling');
        if (u === 1) return cap(d === 2 ? w('niece', 'nephew', 'niece or nephew') : `${great(d - 3)}${w('grandniece', 'grandnephew', 'grandniece or grandnephew')}`);
        if (d === 1) return cap(u === 2 ? w('aunt', 'uncle', 'aunt or uncle') : `${great(u - 3)}${w('great-aunt', 'great-uncle', 'great-aunt or great-uncle')}`);
        const ord = ['', 'first', 'second', 'third', 'fourth', 'fifth'];
        const degree = Math.min(u, d) - 1, removed = Math.abs(u - d);
        const base = degree === 1 ? 'cousin' : `${ord[degree] || `${degree}th`} cousin`;
        return cap(removed ? `${base}, ${removed === 1 ? 'once' : removed === 2 ? 'twice' : `${removed} times`} removed` : base);
    }

    // A trip covering the month wins (the later-starting one if two do);
    // otherwise the latest residence started by the month; otherwise the
    // birthplace.
    function placeAt(p, st) {
        let trip = null;
        for (const t of p.trips) {
            if (t.s && t.e && t.s.first <= st.last && t.e.last >= st.first) {
                if (!trip || t.s.first > trip.s.first || (t.s.first === trip.s.first && t.i > trip.i)) trip = t;
            }
        }
        if (trip) return trip.place_id;
        let res = null;
        for (const r of p.res) {
            if (r.s && r.s.first <= st.last && (!res || r.s.first > res.s.first || (r.s.first === res.s.first && r.i > res.i))) res = r;
        }
        return res ? res.place_id : p.birth_place_id || null;
    }

    // Each branch's hue range is shared out in family-line order (a parent,
    // then their children, oldest first), so a sub-family gets neighbouring
    // shades; lighter and darker shades alternate so close relatives differ.
    function assignColours(people) {
        const groups = new Map();
        for (const p of people) {
            const b = p.branch || '_';
            if (!groups.has(b)) groups.set(b, []);
            groups.get(b).push(p);
        }
        const extras = [...groups.keys()].filter(b => !BRANCH_STYLES[b]);
        for (const [b, list] of groups) {
            const style = BRANCH_STYLES[b] || EXTRA_STYLES[extras.indexOf(b) % EXTRA_STYLES.length];
            const inGroup = new Set(list);
            const byBirth = (x, y) => (x.bornR.first < y.bornR.first ? -1 : x.bornR.first > y.bornR.first ? 1 : 0);
            const ordered = [];
            const seen = new Set();
            const visit = (p) => {
                if (seen.has(p)) return;
                seen.add(p);
                ordered.push(p);
                list.filter(c => c.parentsIn.includes(p)).sort(byBirth).forEach(visit);
            };
            list.filter(p => !p.parentsIn.some(par => inGroup.has(par))).sort(byBirth).forEach(visit);
            list.sort(byBirth).forEach(visit);
            ordered.forEach((p, k) => {
                p.shape = style.shape;
                if (p.color) return;
                const f = ordered.length === 1 ? 0.5 : k / (ordered.length - 1);
                const hue = ((style.from + (style.to - style.from) * f) % 360 + 360) % 360;
                const light = k % 2 ? 60 : 42;
                p.color = `hsl(${Math.round(hue)} 68% ${light}%)`;
            });
        }
        for (const p of people) {
            p.initials = `${(p.first_name || '?').charAt(0)}${(p.last_name || '').charAt(0)}`.toUpperCase();
            p.fullName = [p.first_name, p.last_name].filter(Boolean).join(' ');
        }
    }

    function branchTitle(branch, list) {
        if (branch === 'ab') return 'Both sides';
        const eldest = [...list].sort((x, y) => (x.bornR.first < y.bornR.first ? -1 : 1))[0];
        return eldest?.last_name ? `${eldest.last_name} side` : 'Family';
    }

    // ── Main view ───────────────────────────────────────────────────────────
    let map = null;
    let current = 0;
    const hidden = new Set();          // person ids switched off in the legend
    let selected = null;               // person id picked from a pin or the legend
    let hovered = null;                // person id under the pointer (pin or legend row)
    const layers = new Map();          // id → { marker, trail, dots, place, pathLen, dead }

    function showMain(data, { demo }) {
        $('fam-gate').hidden = true;
        $('fam-main').hidden = false;
        $('fam-demo-badge').hidden = !demo;
        $('fam-signout').hidden = demo;
        $('fam-who').textContent = demo ? '' : `Signed in as ${session?.name || ''}`;
        model = buildModel(data);
        selected = hovered = null;
        if (model.people.length) {
            $('fam-subtitle').textContent = `Where everyone was, ${model.startYear} to today`;
        }
        initMap();
        buildSlider();
        buildLegend();
        const fromHash = location.hash.match(/^#(\d{4})-(\d{2})$/);
        const start = fromHash ? model.stepOf(`${fromHash[1]}-${fromHash[2]}-01`) : model.steps.length - 1;
        setStep(start, { animate: false });
        fitToNow();
        $('fam-life').hidden = !model.people.length;
        renderLife(true);
        if (!model.people.length) {
            $('fam-count').textContent = session?.role === 'owner'
                ? 'No family data yet. Import a file below.' : 'No family data yet.';
        }
    }

    // Opening view: where the pins are on the opening date, not every place in the
    // file (one trip to Kyoto would otherwise shrink a family that stayed in one country).
    function fitToNow() {
        const pts = [];
        for (const l of layers.values()) {
            if (l.state !== 'alive' || !map.hasLayer(l.marker)) continue;
            const pl = model.places.get(l.place);
            if (pl) pts.push([pl.lat, pl.lng]);
        }
        if (!pts.length) for (const pl of model.places.values()) pts.push([pl.lat, pl.lng]);
        if (pts.length) map.fitBounds(L.latLngBounds(pts).pad(0.2), { maxZoom: 7 });
        else map.setView([39, -96], 4);
        $('fam-map').classList.toggle('fam-show-names', map.getZoom() >= NAME_ZOOM);
    }

    function initMap() {
        if (map) {
            for (const l of layers.values()) { l.marker.remove(); l.trail.remove(); l.dots.remove(); }
            layers.clear();
        } else {
            map = L.map('fam-map', {
                fullscreenControl: true,
                fullscreenControlOptions: { position: 'topleft' },
                worldCopyJump: false, // pins live at view longitudes (CENTER_LNG ± 180), not -180..180
                minZoom: 1,
            }).setView([39, -96], 4); // provisional, so pins have elements on the first render; fitToNow() replaces it

            setupMapBasemaps(map, {
                defaultBasemap: 'greyscale',
                onThemeChange: dark => $('fam-map').classList.toggle('fam-dark', dark),
            });
            map.on('zoomend', () => $('fam-map').classList.toggle('fam-show-names', map.getZoom() >= NAME_ZOOM));
            // A click on the map itself (not a pin) or Esc lets go of the selected person.
            map.on('click', () => selectPerson(null));
            $('fam-selected-clear').onclick = () => selectPerson(null);
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && selected) selectPerson(null); });
            map.on('popupclose', (e) => { if (e.popup === cardPopup) cardFor = null; });
            $('fam-sheet-close').onclick = () => closeCard();
            wirePlayback();
        }
        closeCard();
        pause();
        for (const p of model.people) {
            const icon = L.divIcon({
                className: 'fam-pin-icon',
                html: `<div class="fam-pin-wrap"><div class="fam-pin fam-${p.shape}" style="--c:${esc(p.color)}"><span>${esc(p.initials)}</span></div>`
                    + `<div class="fam-pin-name">${esc(p.first_name)}</div></div>`,
                iconSize: [28, 28],
                iconAnchor: [14, 14],
            });
            const marker = L.marker([0, 0], { icon, keyboard: true, title: p.fullName, riseOnHover: true });
            // A click picks the person and opens their card (a popup, or the sheet on phones).
            marker.on('click', () => selectPerson(p.id, { fly: false }));
            marker.on('mouseover', () => setHover(p.id));
            marker.on('mouseout', () => setHover(null));
            const trail = L.polyline([], { color: p.color, weight: 2.5, opacity: 0.75, interactive: false });
            const dots = L.layerGroup();
            layers.set(p.id, { marker, trail, dots, place: null, pathLen: -1, state: 'none', ll: null });
        }
    }

    // ── Slider ──────────────────────────────────────────────────────────────
    function buildSlider() {
        const slider = $('fam-slider');
        const n = model.steps.length;
        slider.max = String(n - 1);
        const pct = (i) => `${(n > 1 ? i / (n - 1) : 0) * 100}%`;

        const ticks = $('fam-ticks');
        ticks.textContent = '';
        const marks = new Map();
        const mark = (i, kind) => marks.set(`${i}:${kind}`, { i, kind });
        for (const p of model.people) {
            mark(p.birthStep, 'birth');
            if (p.deathStep !== null) mark(p.deathStep, 'death');
            p.path.slice(1).forEach(s => mark(s.i, 'move'));
        }
        for (const { i, kind } of marks.values()) {
            const t = document.createElement('span');
            t.className = `fam-tick fam-tick-${kind}`;
            t.style.left = pct(i);
            ticks.appendChild(t);
        }

        const years = $('fam-years');
        years.textContent = '';
        const span = n / 12;
        const every = span > 60 ? 10 : span > 25 ? 5 : span > 8 ? 2 : 1;
        for (let k = 0; k < n; k += 12) {
            const y = model.steps[k].y;
            if (y % every) continue;
            const label = document.createElement('span');
            label.textContent = y;
            label.style.left = pct(k);
            years.appendChild(label);
        }

        slider.oninput = () => { pause(); setStep(+slider.value, { animate: true }); };
        slider.onkeydown = (e) => {
            if (!e.shiftKey) return;
            pause();
            const d = { ArrowRight: 12, ArrowUp: 12, ArrowLeft: -12, ArrowDown: -12 }[e.key];
            if (!d) return;
            e.preventDefault();
            setStep(Math.max(0, Math.min(n - 1, current + d)), { animate: true });
        };
    }

    let hashTimer = null;
    function setStep(i, { animate }) {
        current = i;
        $('fam-slider').value = String(i);
        const st = model.steps[i];
        $('fam-date').textContent = `${MONTHS[st.mo - 1]} ${st.y}`;
        render(animate);
        refreshCard();
        renderLife(false);
        followSelected();
        clearTimeout(hashTimer);
        hashTimer = setTimeout(() => history.replaceState(null, '', `${location.pathname}${location.search}#${st.key}`), 250);
    }

    // ── Rendering ───────────────────────────────────────────────────────────
    function render(animate) {
        const i = current;
        let alive = 0;
        const shown = [];
        for (const p of model.people) {
            const L_ = layers.get(p.id);
            const born = i >= p.birthStep;
            const dead = p.deathStep !== null && i >= p.deathStep;
            if (born && !dead) alive++;
            const visible = born && !hidden.has(p.id);
            if (!visible) { hide(L_); continue; }

            // Trail: every place the pin has been, up to now.
            const path = p.path.filter(s => s.i <= i);
            if (path.length !== L_.pathLen || dead !== (L_.state === 'dead')) {
                L_.trail.setLatLngs(trailLatLngs(path));
                L_.dots.clearLayers();
                for (const s of path) {
                    const pl = model.places.get(s.place);
                    if (pl) L_.dots.addLayer(L.circleMarker([pl.lat, pl.lng], {
                        radius: 2.5, color: p.color, weight: 1, fillColor: p.color, fillOpacity: dead ? 0.3 : 0.9, interactive: false,
                    }));
                }
                L_.pathLen = path.length;
            }
            if (!map.hasLayer(L_.trail)) L_.trail.addTo(map);
            if (!map.hasLayer(L_.dots)) L_.dots.addTo(map);

            const placeId = dead ? p.deathPlace : path[path.length - 1]?.place;
            const pl = model.places.get(placeId);
            if (!pl) { L_.marker.remove(); continue; }
            const wasState = L_.state;
            L_.state = dead ? 'dead' : 'alive';
            L_.place = placeId;
            shown.push({ p, L: L_, pl, dead, newborn: wasState === 'none' && !dead && i - p.birthStep <= 2 });
        }

        // Fan out pins that share a place so each can be tapped.
        const byPlace = new Map();
        for (const s of shown) {
            if (!byPlace.has(s.L.place)) byPlace.set(s.L.place, []);
            byPlace.get(s.L.place).push(s);
        }
        for (const group of byPlace.values()) {
            group.forEach((s, k) => {
                const target = L.latLng(s.pl.lat, s.pl.lng);
                const m = s.L.marker;
                if (!map.hasLayer(m)) { m.setLatLng(target).addTo(map); s.L.ll = target; }
                else moveMarker(s.L, target, animate && !reducedMotion);
                const el = m.getElement();
                if (!el) return;
                const n = group.length;
                const r = n > 1 ? Math.max(16, 5 * n) : 0; // ~30 px of circle per pin, so they don't overlap
                const a = (2 * Math.PI * k) / Math.max(n, 1) - Math.PI / 2;
                el.style.setProperty('--dx', `${Math.round(r * Math.cos(a))}px`);
                el.style.setProperty('--dy', `${Math.round(r * Math.sin(a))}px`);
                el.classList.toggle('fam-is-dead', s.dead);
                if (s.newborn && !reducedMotion) {
                    el.classList.remove('fam-pulse');
                    void el.offsetWidth;
                    el.classList.add('fam-pulse');
                }
            });
        }
        $('fam-count').textContent = model.people.length ? `${alive} ${alive === 1 ? 'person' : 'people'}` : $('fam-count').textContent;
        applyEmphasis();
    }

    // ── Hover + selection ───────────────────────────────────────────────────
    // As on the site's other maps: a pin grows under the pointer, its legend row
    // lights up (and the other way round), and picking someone, from a pin or the
    // legend, brings them forward with their trail while everyone else dims.
    function applyEmphasis() {
        $('fam-map').classList.toggle('fam-has-selection', !!selected);
        for (const p of model.people) {
            const l = layers.get(p.id);
            if (!l) continue;
            const dead = l.state === 'dead';
            const on = p.id === selected || p.id === hovered;
            const dim = !!selected && !on;
            l.trail.setStyle({
                weight: on ? 4 : 2.5,
                opacity: dim ? 0.12 : on ? (dead ? 0.6 : 1) : (dead ? 0.28 : 0.75),
                dashArray: dead ? '4 5' : null,
            });
            if (on && map.hasLayer(l.trail)) l.trail.bringToFront();
            l.marker.setZIndexOffset(p.id === selected ? 2000 : p.id === hovered ? 1000 : 0);
            const el = l.marker.getElement();
            if (el) {
                el.classList.toggle('fam-hover', p.id === hovered);
                el.classList.toggle('fam-selected', p.id === selected);
                el.classList.toggle('fam-dimmed', dim);
            }
        }
        document.querySelectorAll('#fam-legend .fam-legend-item').forEach(row => {
            row.classList.toggle('is-hover', row.dataset.id === hovered);
            row.classList.toggle('is-selected', row.dataset.id === selected);
        });
        const chip = $('fam-selected-chip');
        const p = selected && model.people.find(x => x.id === selected);
        chip.hidden = !p;
        if (p) {
            $('fam-selected-name').textContent = p.fullName;
            chip.style.setProperty('--c', p.color);
            $('fam-follow-name').textContent = p.first_name || p.fullName;
        }
        $('fam-follow-wrap').hidden = !p;
    }

    function setHover(id) {
        if (hovered === id) return;
        hovered = id;
        applyEmphasis();
    }

    // Picks a person (null lets go). From the legend it also switches them on,
    // moves the slider to their birth if they aren't born yet, brings their pin
    // into view and opens its popup.
    function selectPerson(id, { fly = true, card = true } = {}) {
        // Picking the person whose card is open again lets go of them.
        if (!id || (id === selected && card && cardFor === id)) {
            selected = null;
            closeCard();
            applyEmphasis();
            renderLife(true);
            return;
        }
        const p = model.byId.get(id);
        if (!p) return;
        const changed = selected !== id;
        selected = id;
        if (hidden.has(id)) { hidden.delete(id); buildLegend(); }
        if (current < p.birthStep) setStep(p.birthStep, { animate: true });
        else render(false);
        if (changed) renderLife(true);
        // Bring the legend row into view inside the legend only (never scroll the page).
        const box = $('fam-legend'), row = box.querySelector(`[data-id="${CSS.escape(id)}"]`);
        if (row && (row.offsetTop < box.scrollTop || row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight)) {
            box.scrollTop = row.offsetTop - box.clientHeight / 2;
        }
        const l = layers.get(id);
        const ll = l.ll || (map.hasLayer(l.marker) ? l.marker.getLatLng() : null);
        if (!ll) { if (card) openCard(id); return; }
        const inView = map.getBounds().pad(-0.1).contains(ll);
        if (fly && !inView) {
            map.flyTo(ll, Math.max(map.getZoom(), 4), { duration: reducedMotion ? 0 : 0.8 });
            if (card) map.once('moveend', () => openCard(id));
        } else if (card) {
            openCard(id);
        }
    }

    function hide(l) {
        l.marker.remove(); l.trail.remove(); l.dots.remove();
        l.state = 'none'; l.pathLen = -1;
    }

    // Pins glide to a new place while the slider moves; they jump with
    // reduced motion on.
    function moveMarker(l, target, animate) {
        const from = l.ll || l.marker.getLatLng();
        l.ll = target;
        if (l.anim) cancelAnimationFrame(l.anim);
        if (!animate || from.equals(target)) { l.marker.setLatLng(target); return; }
        const t0 = performance.now();
        const step = (now) => {
            const k = Math.min(1, (now - t0) / GLIDE_MS);
            const e = 1 - Math.pow(1 - k, 3);
            l.marker.setLatLng([from.lat + (target.lat - from.lat) * e, from.lng + (target.lng - from.lng) * e]);
            l.anim = k < 1 ? requestAnimationFrame(step) : null;
        };
        l.anim = requestAnimationFrame(step);
    }

    // Longitude moved into the US-centred view (CENTER_LNG ± 180).
    function toView(lng) {
        let x = ((lng - CENTER_LNG) % 360 + 540) % 360 - 180;   // -180..180 around the centre
        return x + CENTER_LNG;
    }

    // Each leg runs between the two pins as the map shows them. Long legs follow
    // the great circle when it stays on this side of the view's edge (the US to
    // Japan over the Pacific, to Europe over the Atlantic); a leg that would leave
    // the view (Europe to Japan the short way, across the edge) bows across the
    // map instead, so a trail never wraps round.
    function trailLatLngs(path) {
        const out = [];
        let prev = null;
        for (const s of path) {
            const pl = model.places.get(s.place);
            if (!pl) continue;
            const cur = [pl.lat, pl.lng];
            if (prev) out.push(...leg(prev, cur).slice(1));
            else out.push(cur);
            prev = cur;
        }
        return out;
    }

    function leg(a, b) {
        const pts = arc(a, b);
        if (pts.length <= 2) return [a, b];
        // Unwrap the arc from a's view longitude; it must land on b's.
        const out = [a];
        for (let k = 1; k < pts.length; k++) {
            let lng = pts[k][1];
            const p = out[k - 1][1];
            while (lng - p > 180) lng -= 360;
            while (lng - p < -180) lng += 360;
            out.push([pts[k][0], lng]);
        }
        if (Math.abs(out[out.length - 1][1] - b[1]) < 1e-6) { out[out.length - 1] = b; return out; }
        // The great circle would cross the edge: bow a curve between the pins instead.
        const n = pts.length - 1, lift = Math.min(25, Math.abs(b[1] - a[1]) / 8);
        const bowed = [];
        for (let k = 0; k <= n; k++) {
            const f = k / n;
            bowed.push([a[0] + (b[0] - a[0]) * f + lift * Math.sin(Math.PI * f), a[1] + (b[1] - a[1]) * f]);
        }
        return bowed;
    }

    function arc(a, b) {
        const rad = Math.PI / 180;
        const [la1, lo1, la2, lo2] = [a[0] * rad, a[1] * rad, b[0] * rad, b[1] * rad];
        const d = 2 * Math.asin(Math.sqrt(Math.sin((la2 - la1) / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin((lo2 - lo1) / 2) ** 2));
        const km = d * 6371;
        if (km < 200 || !d) return [a, b];
        const n = Math.min(64, Math.max(8, Math.round(km / 150)));
        const pts = [];
        for (let k = 0; k <= n; k++) {
            const f = k / n;
            const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
            const x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2);
            const y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2);
            const z = A * Math.sin(la1) + B * Math.sin(la2);
            pts.push([Math.atan2(z, Math.sqrt(x * x + y * y)) / rad, Math.atan2(y, x) / rad]);
        }
        return pts;
    }

    function ageAt(p, st) {
        const [by, bm] = [+p.bornR.first.slice(0, 4), +p.bornR.first.slice(5, 7)];
        let age = st.y - by - (st.mo < bm ? 1 : 0);
        return Math.max(0, age);
    }

    function placeLabel(pl) {
        return pl ? [pl.name, pl.region].filter(Boolean).join(', ') : '';
    }

    // ── "Right now" card: who, where and what at the slider's date ───────────
    // A popup on the pin, or a sheet over the bottom of the map on phones.
    // It follows the slider while open.
    const isPhone = () => matchMedia('(max-width: 640px)').matches;
    const yearOf = (d) => String(d || '').slice(0, 4);

    function cardHtml(p) {
        const st = model.steps[current];
        const l = layers.get(p.id);
        const dead = p.deathStep !== null && current >= p.deathStep;
        const pl = model.places.get(l?.place);
        const head = `<div class="fam-card-head"><span class="fam-swatch fam-${p.shape}" style="--c:${esc(p.color)}"></span>`
            + `<strong>${esc(p.fullName)}</strong>${p.nickname ? ` <span class="fam-dim">“${esc(p.nickname)}”</span>` : ''}</div>`;
        const sub = [p.relation, dead ? `${yearOf(p.born)}–${yearOf(p.died)}` : `Age ${ageAt(p, st)}`].filter(Boolean).join(' · ');
        const lines = [];
        const mine = model.stories.filter(s => s.p === p);
        if (dead) {
            lines.push(`Died ${esc(showDate(p.died))}${p.deathPlace ? ` in <b>${esc(placeLabel(model.places.get(p.deathPlace)))}</b>` : ''}`);
        } else {
            const trip = mine.find(s => s.kind === 'trip' && s.from <= current && s.to >= current && s.place === l?.place);
            if (trip) {
                lines.push(`In <b>${esc(placeLabel(pl))}</b>: ${esc(trip.label)}`);
                if (trip.note) lines.push(`<span class="fam-dim">${esc(trip.note)}</span>`);
            } else {
                const since = [...p.path].reverse().find(s => s.i <= current);
                const sinceText = !since ? '' : since.i === p.birthStep ? ' since birth' : ` since ${model.steps[since.i].y}`;
                lines.push(`Living in <b>${esc(placeLabel(pl))}</b>${sinceText}`);
                const home = [...mine].reverse().find(s => (s.kind === 'move' || s.kind === 'home') && s.from <= current && s.place === l?.place);
                if (home?.note) lines.push(`<span class="fam-dim">${esc(home.note)}</span>`);
            }
        }
        // What they were doing: events within a year either side of the date.
        const near = mine.filter(s => (s.kind === 'event' || s.kind === 'born') && Math.abs(s.from - current) <= 12);
        const nearHtml = near.length ? `<ul class="fam-card-events">${near.map(s => `<li><span class="fam-dim">${esc(showDate(s.date))}</span> ${esc(s.title)}`
            + `${s.note ? `<div class="fam-card-story">${esc(s.note)}</div>` : ''}</li>`).join('')}</ul>` : '';
        return `<div class="fam-card" style="--c:${esc(p.color)}">${head}${sub ? `<div class="fam-card-sub">${esc(sub)}</div>` : ''}`
            + `<p>${lines.join('<br>')}</p>${nearHtml}`
            + `<button type="button" class="fam-link fam-card-life" data-fam-life>Life story ↓</button></div>`;
    }

    let cardFor = null;      // person id whose card is open
    let cardPopup = null;    // the desktop popup (reused)

    function openCard(id) {
        cardFor = id;
        refreshCard();
    }

    function closeCard() {
        cardFor = null;
        if (cardPopup && map?.hasLayer(cardPopup)) map.closePopup(cardPopup);
        $('fam-sheet').hidden = true;
    }

    function refreshCard() {
        if (!cardFor) return;
        const p = model.byId.get(cardFor);
        const l = layers.get(cardFor);
        if (!p || !l || !map.hasLayer(l.marker)) { closeCard(); return; }
        if (isPhone()) {
            if (cardPopup && map.hasLayer(cardPopup)) { const keep = cardFor; map.closePopup(cardPopup); cardFor = keep; }
            $('fam-sheet-body').innerHTML = cardHtml(p);
            $('fam-sheet').hidden = false;
            return;
        }
        $('fam-sheet').hidden = true;
        if (!cardPopup) cardPopup = L.popup({ maxWidth: 300, minWidth: 220, offset: [0, -10], className: 'fam-card-popup' });
        cardPopup.options.autoPan = !playing;    // never drag the map around while playing
        cardPopup.setLatLng(l.ll || l.marker.getLatLng()).setContent(cardHtml(p));
        if (!map.hasLayer(cardPopup)) cardPopup.openOn(map);
    }

    // ── Life timeline (under the map) ───────────────────────────────────────
    // With someone picked: every home, trip and event of their life, the ones
    // covering the date highlighted. Otherwise: what the family was doing in the
    // years around the date. A click on an entry moves the slider (and the map) there.
    let lifeKey = null;      // what the list shows: person id, or 'year:<y>'
    let lifeEntries = [];

    function renderLife(rebuild) {
        if (!model?.people.length) return;
        const st = model.steps[current];
        const key = selected ? selected : `year:${st.y}`;
        if (rebuild || key !== lifeKey) {
            lifeKey = key;
            const list = $('fam-life-list');
            if (selected) {
                const p = model.byId.get(selected);
                // The birthplace as a first home only repeats "Born in"; leave it out.
                lifeEntries = model.stories.filter(s => s.p === p && s.kind !== 'home');
                $('fam-life-title').innerHTML = `<span class="fam-swatch fam-${p.shape}" style="--c:${esc(p.color)}"></span> ${esc(p.fullName)}`
                    + `<span class="fam-dim">${p.relation ? ` · ${esc(p.relation)}` : ''} · ${esc(yearOf(p.born))}–${p.died ? esc(yearOf(p.died)) : ''}</span>`;
                // The bio carries what has no date yet ("worked at the post office").
                $('fam-life-bio').textContent = p.bio || '';
                $('fam-life-bio').hidden = !p.bio;
            } else {
                $('fam-life-bio').hidden = true;
                const lo = (st.y - 1 - model.startYear) * 12, hi = (st.y + 2 - model.startYear) * 12 - 1;
                lifeEntries = model.stories.filter(s => s.kind !== 'home' && s.from >= lo && s.from <= hi && !hidden.has(s.p.id));
                $('fam-life-title').textContent = `Around ${st.y}`;
            }
            list.innerHTML = lifeEntries.length ? lifeEntries.map((s, k) => `<li class="fam-life-item fam-kind-${s.kind}" data-k="${k}" style="--c:${esc(s.p.color)}">`
                + `<button type="button"><span class="fam-life-date">${esc(showDate(s.date))}${s.end && s.kind !== 'event' ? `–${esc(showDate(s.end))}` : ''}</span>`
                + `<span class="fam-life-text"><strong>${esc(selected ? s.title : s.line)}</strong>`
                + `${s.note ? `<span class="fam-life-note">${esc(s.note)}</span>` : ''}</span></button></li>`).join('')
                : `<li class="fam-life-empty fam-dim">Nothing recorded for these years.</li>`;
        }
        // Highlight what covers the date; dim what hasn't happened yet.
        const list = $('fam-life-list');
        let firstNow = null;
        list.querySelectorAll('.fam-life-item').forEach(li => {
            const s = lifeEntries[+li.dataset.k];
            const now = s.from <= current && s.to >= current;
            li.classList.toggle('is-now', now);
            li.classList.toggle('is-future', s.from > current);
            if (now && !firstNow) firstNow = li;
        });
        // Keep the highlighted entry in view inside the list (never scroll the page).
        if (firstNow && (firstNow.offsetTop < list.scrollTop || firstNow.offsetTop + firstNow.offsetHeight > list.scrollTop + list.clientHeight)) {
            list.scrollTop = firstNow.offsetTop - 8;
        }
    }

    function onLifeClick(e) {
        const li = e.target.closest('.fam-life-item');
        if (!li) return;
        const s = lifeEntries[+li.dataset.k];
        if (!s) return;
        pause();
        setStep(Math.max(s.from, s.p.birthStep), { animate: true });
        if (selected !== s.p.id) { selectPerson(s.p.id); return; }
        const pl = model.places.get(s.place);
        if (pl) {
            const ll = L.latLng(pl.lat, pl.lng);
            if (!map.getBounds().pad(-0.1).contains(ll)) map.flyTo(ll, Math.max(map.getZoom(), 4), { duration: reducedMotion ? 0 : 0.8 });
        }
        openCard(s.p.id);
    }

    // ── Play, captions, Follow ──────────────────────────────────────────────
    // Plays from the current date at 1, 2 or 5 years a second. Each birth, move,
    // trip, event or death holds the date for HOLD_MS with a caption over the map.
    const HOLD_MS = 1800;
    let playing = false, speed = 2, playRaf = 0, lastT = 0, acc = 0, holdUntil = 0, captionTimer = 0;

    function wirePlayback() {
        $('fam-play').onclick = () => (playing ? pause() : play());
        document.querySelectorAll('.fam-speed button').forEach(b => {
            b.onclick = () => {
                speed = +b.dataset.speed;
                document.querySelectorAll('.fam-speed button').forEach(x => x.setAttribute('aria-pressed', String(x === b)));
            };
        });
        $('fam-follow').onchange = () => followSelected();
        $('fam-life-list').onclick = onLifeClick;
        document.addEventListener('click', (e) => {
            if (!e.target.closest('[data-fam-life]')) return;
            $('fam-life').scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' });
        });
    }

    function setPlayUi() {
        const b = $('fam-play');
        b.querySelector('.fam-play-icon').textContent = playing ? '❚❚' : '▶';
        b.querySelector('.fam-play-label').textContent = playing ? 'Pause' : 'Play';
        b.setAttribute('aria-label', playing ? 'Pause' : 'Play');
        b.classList.toggle('is-playing', playing);
        // Don't read out every month while playing; the caption says what matters.
        $('fam-date').setAttribute('aria-live', playing ? 'off' : 'polite');
    }

    function play() {
        if (!model?.people.length) return;
        if (current >= model.steps.length - 1) setStep(0, { animate: false });
        playing = true;
        acc = 0;
        holdUntil = 0;
        lastT = performance.now();
        setPlayUi();
        playRaf = requestAnimationFrame(tick);
    }

    function pause() {
        if (!playing) return;
        playing = false;
        cancelAnimationFrame(playRaf);
        setPlayUi();
        clearTimeout(captionTimer);
        captionTimer = setTimeout(hideCaption, 2500);
    }

    function tick(now) {
        if (!playing) return;
        const dt = Math.min(100, now - lastT);    // a background tab doesn't leap ahead on return
        lastT = now;
        if (now >= holdUntil) {
            acc += (dt * speed * 12) / 1000;
            while (acc >= 1) {
                acc -= 1;
                if (current >= model.steps.length - 1) { pause(); return; }
                setStep(current + 1, { animate: true });
                const caps = (model.storiesAt.get(current) || []).filter(s => CAPTION_KINDS.has(s.kind) && !hidden.has(s.p.id));
                if (caps.length) {
                    showCaption(caps);
                    holdUntil = now + HOLD_MS;
                    acc = 0;
                    break;
                }
            }
        }
        playRaf = requestAnimationFrame(tick);
    }

    function showCaption(caps) {
        const st = model.steps[current];
        const more = caps.length > 3 ? ` · and ${caps.length - 3} more` : '';
        const el = $('fam-caption');
        el.innerHTML = `<span class="fam-caption-date">${esc(MONTHS[st.mo - 1])} ${st.y}</span> `
            + caps.slice(0, 3).map(s => `<span class="fam-caption-item" style="--c:${esc(s.p.color)}">${esc(s.line)}</span>`).join('') + esc(more);
        el.hidden = false;
        clearTimeout(captionTimer);
        captionTimer = setTimeout(hideCaption, HOLD_MS + 2500);
    }

    function hideCaption() { $('fam-caption').hidden = true; }

    // Follow keeps the picked person's pin in view as the date moves.
    function followSelected() {
        if (!selected || !$('fam-follow').checked) return;
        const l = layers.get(selected);
        if (!l?.ll || !map.hasLayer(l.marker)) return;
        map.panInside(l.ll, { padding: [70, 70], animate: !reducedMotion });
    }

    // ── Legend ──────────────────────────────────────────────────────────────
    function buildLegend() {
        const box = $('fam-legend');
        box.textContent = '';
        // No people yet: drop the legend column so the map fills the card.
        box.hidden = !model.people.length;
        box.parentElement.classList.toggle('fam-no-legend', box.hidden);
        map?.invalidateSize();
        if (box.hidden) return;
        const groups = new Map();
        for (const p of model.people) {
            const b = p.branch || '_';
            if (!groups.has(b)) groups.set(b, []);
            groups.get(b).push(p);
        }
        const keys = [...groups.keys()].sort((x, y) => {
            const ix = BRANCH_ORDER.indexOf(x), iy = BRANCH_ORDER.indexOf(y);
            return (ix < 0 ? 99 : ix) - (iy < 0 ? 99 : iy);
        });
        for (const b of keys) {
            const list = groups.get(b).slice().sort((x, y) => (x.bornR.first < y.bornR.first ? -1 : 1));
            const sec = document.createElement('section');
            sec.className = 'fam-legend-group';
            const h = document.createElement('h4');
            h.textContent = branchTitle(b, list);
            const all = document.createElement('button');
            all.type = 'button';
            all.className = 'fam-link';
            all.textContent = 'all / none';
            all.onclick = () => {
                const anyOn = list.some(p => !hidden.has(p.id));
                list.forEach(p => (anyOn ? hidden.add(p.id) : hidden.delete(p.id)));
                if (selected && hidden.has(selected)) { selected = null; closeCard(); }
                buildLegend();
                render(false);
            };
            h.appendChild(all);
            sec.appendChild(h);
            for (const p of list) {
                // Row = show/hide checkbox + a button that picks the person.
                const row = document.createElement('div');
                row.className = 'fam-legend-item';
                row.dataset.id = p.id;
                row.style.setProperty('--c', p.color);
                row.classList.toggle('is-off', hidden.has(p.id));
                row.onmouseenter = () => setHover(p.id);
                row.onmouseleave = () => setHover(null);
                const cb = document.createElement('input');
                cb.type = 'checkbox';
                cb.checked = !hidden.has(p.id);
                cb.setAttribute('aria-label', `Show ${p.fullName}`);
                cb.onchange = () => {
                    cb.checked ? hidden.delete(p.id) : hidden.add(p.id);
                    row.classList.toggle('is-off', !cb.checked);
                    if (!cb.checked && selected === p.id) { selected = null; closeCard(); }
                    render(false);
                };
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'fam-legend-name';
                btn.title = `Show ${p.fullName} on the map`;
                const sw = document.createElement('span');
                sw.className = `fam-swatch fam-${p.shape}`;
                const name = document.createElement('span');
                name.className = 'fam-legend-label';
                name.textContent = p.fullName;
                const yrs = document.createElement('span');
                yrs.className = 'fam-dim';
                yrs.textContent = `${p.bornR.first.slice(0, 4)}${p.diedR ? `–${p.diedR.first.slice(0, 4)}` : ''}`;
                btn.append(sw, name, yrs);
                btn.onclick = () => selectPerson(p.id);
                row.append(cb, btn);
                sec.appendChild(row);
            }
            box.appendChild(sec);
        }
    }

    // ── Owner: Family Access + data ─────────────────────────────────────────
    let adminWired = false;

    function initAdmin() {
        $('fam-admin').hidden = false;
        $('fam-updated').textContent = model?.updated ? `Last import ${new Date(model.updated).toLocaleString()}` : '';
        loadAccess();
        loadSnapshots();
        if (adminWired) return;
        adminWired = true;

        $('fam-invite-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const name = new FormData(e.target).get('name');
            const r = await api('POST', '/family/invite', { body: { name } });
            if (!r.ok) return;
            e.target.reset();
            showInvite(r.json);
            loadAccess();
        });
        $('fam-invite-copy').addEventListener('click', async () => {
            const input = $('fam-invite-link');
            try { await navigator.clipboard.writeText(input.value); } catch { input.select(); document.execCommand('copy'); }
            $('fam-invite-copy').textContent = 'Copied';
            setTimeout(() => { $('fam-invite-copy').textContent = 'Copy'; }, 1500);
        });

        $('fam-import').addEventListener('change', async (e) => {
            const file = e.target.files[0];
            e.target.value = '';
            if (!file) return;
            const out = $('fam-import-result');
            out.textContent = 'Importing…';
            const r = await api('POST', '/family/import', { body: await file.text() });
            if (r.ok) {
                const s = r.json.summary;
                out.textContent = `Imported ${s.people} people, ${s.places} places, ${s.residences} residences, ${s.trips} trips and ${s.events} events. The previous data was saved as a snapshot.`;
                await reloadData();
            } else {
                out.textContent = '';
                const p = document.createElement('p');
                p.className = 'fam-error';
                p.textContent = r.json?.error || `Import failed (${r.status})`;
                out.appendChild(p);
                if (r.json?.problems?.length) {
                    const ul = document.createElement('ul');
                    for (const msg of r.json.problems) {
                        const li = document.createElement('li');
                        li.textContent = msg;
                        ul.appendChild(li);
                    }
                    out.appendChild(ul);
                }
            }
        });

        $('fam-export').addEventListener('click', async () => {
            const r = await api('GET', '/family/export');
            if (!r.ok) return;
            const blob = new Blob([JSON.stringify(r.json, null, 2)], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `family-${new Date().toISOString().slice(0, 10)}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 5000);
        });
    }

    async function reloadData() {
        const all = await api('GET', '/family/all');
        if (!all.ok) return;
        const keep = current;
        showMain(all.json, { demo: false });
        setStep(Math.min(keep, model.steps.length - 1), { animate: false });
        $('fam-updated').textContent = model.updated ? `Last import ${new Date(model.updated).toLocaleString()}` : '';
        loadSnapshots();
    }

    function showInvite({ name, invite }) {
        $('fam-invite-out').hidden = false;
        $('fam-invite-name').textContent = name;
        $('fam-invite-link').value = `${location.origin}${location.pathname}?invite=${invite}`;
    }

    const fmtDay = (sec) => (sec ? new Date(sec * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');

    // A button that asks once more before acting (no browser dialogs).
    function confirmButton(label, confirmLabel, action) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'fam-btn fam-btn-small';
        b.textContent = label;
        let armed = false;
        b.onclick = async () => {
            if (!armed) {
                armed = true;
                b.textContent = confirmLabel;
                b.classList.add('fam-btn-danger');
                setTimeout(() => { armed = false; b.textContent = label; b.classList.remove('fam-btn-danger'); }, 4000);
                return;
            }
            b.disabled = true;
            await action();
        };
        return b;
    }

    async function loadAccess() {
        const r = await api('GET', '/family/access');
        if (!r.ok) return;
        const tbody = $('fam-access-rows');
        tbody.textContent = '';
        for (const p of r.json.people) {
            const tr = document.createElement('tr');
            const status = p.revoked ? 'Revoked'
                : p.linkPending ? `Link waiting, expires ${fmtDay(p.linkExpires)}`
                : p.sessions ? `Signed in on ${p.sessions} device${p.sessions === 1 ? '' : 's'}`
                : 'Not signed in';
            for (const text of [p.name, fmtDay(p.created), fmtDay(p.lastSeen), status]) {
                const td = document.createElement('td');
                td.textContent = text;
                tr.appendChild(td);
            }
            const actions = document.createElement('td');
            actions.className = 'fam-actions';
            const newLink = document.createElement('button');
            newLink.type = 'button';
            newLink.className = 'fam-btn fam-btn-small';
            newLink.textContent = 'New link';
            newLink.onclick = async () => {
                const x = await api('POST', '/family/new-link', { body: { id: p.id } });
                if (x.ok) { showInvite(x.json); loadAccess(); }
            };
            actions.appendChild(newLink);
            if (!p.revoked) {
                actions.appendChild(confirmButton('Revoke', 'Confirm revoke', async () => {
                    await api('POST', '/family/revoke', { body: { id: p.id } });
                    loadAccess();
                }));
            }
            tr.appendChild(actions);
            tbody.appendChild(tr);
        }
        if (!r.json.people.length) {
            const tr = document.createElement('tr');
            const td = document.createElement('td');
            td.colSpan = 5;
            td.className = 'fam-dim';
            td.textContent = 'No one has been invited yet.';
            tr.appendChild(td);
            tbody.appendChild(tr);
        }

        const reqs = r.json.requests;
        const badge = $('fam-request-badge');
        badge.hidden = !reqs.length;
        badge.textContent = `${reqs.length} new link request${reqs.length === 1 ? '' : 's'}`;
        const box = $('fam-requests');
        box.textContent = '';
        if (reqs.length) {
            const h = document.createElement('h4');
            h.textContent = 'Link requests';
            box.appendChild(h);
            for (const q of reqs) {
                const row = document.createElement('div');
                row.className = 'fam-request-row';
                const text = document.createElement('span');
                text.textContent = `${q.name}${q.note ? `: ${q.note}` : ''} (${fmtDay(q.created)})`;
                const dismiss = document.createElement('button');
                dismiss.type = 'button';
                dismiss.className = 'fam-btn fam-btn-small';
                dismiss.textContent = 'Dismiss';
                dismiss.onclick = async () => {
                    await api('POST', '/family/request/dismiss', { body: { id: q.id } });
                    loadAccess();
                };
                row.append(text, dismiss);
                box.appendChild(row);
            }
        }
    }

    async function loadSnapshots() {
        const r = await api('GET', '/family/snapshots');
        if (!r.ok) return;
        const ul = $('fam-snapshot-list');
        ul.textContent = '';
        for (const s of r.json.snapshots) {
            const li = document.createElement('li');
            const text = document.createElement('span');
            text.textContent = `${new Date(s.created * 1000).toLocaleString()}: ${s.reason} (${s.summary.people} people, ${s.summary.places} places)`;
            li.append(text, confirmButton('Restore', 'Confirm restore', async () => {
                const x = await api('POST', '/family/restore', { body: { id: s.id } });
                $('fam-import-result').textContent = x.ok ? 'Restored. The data before the restore was saved as a snapshot.' : 'Restore failed.';
                if (x.ok) await reloadData();
            }));
            ul.appendChild(li);
        }
        if (!r.json.snapshots.length) {
            const li = document.createElement('li');
            li.className = 'fam-dim';
            li.textContent = 'None yet. One is saved before every import.';
            ul.appendChild(li);
        }
    }
})();

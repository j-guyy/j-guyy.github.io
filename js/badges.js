// Badges page (badges.html): milestone badges earned from Strava, and the big
// events (races, big climbs, routes, goals) from data/events.json.
// Milestones are worked out here from the worker's /activities/all (GPS
// activities + `indoor`), so a new tier shows up after the next sync with
// nothing to keep by hand. Peak and travel lists are linked, not repeated.
(function () {
    const WORKER = window.STRAVA_WORKER_URL || 'https://strava-worker.justinguyette.workers.dev';
    const MI = 1609.344, FT = 3.28084;
    // GPS distances run a little short of a course's official length, so a
    // distance tier counts from 98.5% of it (a 13.0 mi half still counts).
    const DIST_SLACK = 0.985;

    const RUN = ['Run', 'TrailRun', 'VirtualRun'];
    const RIDE = ['Ride', 'GravelRide', 'MountainBikeRide', 'VirtualRide'];
    const HIKE = ['Hike', 'Snowshoe'];
    const SWIM = ['Swim'];
    // Resort skiing (lift-served "climbing") and e-bikes don't count for effort tiers.
    const NOT_EFFORT = ['AlpineSki', 'Snowboard', 'EBikeRide', 'EMountainBikeRide', 'VirtualRide'];

    // One row of medals per group. items() lists what can earn a tier, each
    // { v, d, s, id, name, meta }: activities for most groups, summits for
    // altitude. A tier is earned by any item reaching `at` (distance tiers
    // from DIST_SLACK of it). Tiers start where a badge means something:
    // everyday distances (5K, 10K, a 1 mile swim, 3,000 ft) are left out.
    const actItems = (types, value) => () => state.acts
        .filter(a => types ? types.includes(a.t) : !NOT_EFFORT.includes(a.t))
        .map(a => ({ v: value(a), d: a.d, s: a.s, id: a.i, name: a.n || 'Activity', meta: actMeta(a) }));
    const dist = a => (a.di || 0) / MI;
    // Hiking and bike touring lead (focus: true, shown in Up Next); the rest
    // are earlier chapters (running, swimming, long days are all earned).
    const GROUPS = [
        {
            id: 'hike', name: 'Hiking', focus: true, icon: '🥾', color: '#8bc34a', unit: 'mi', slack: true, items: actItems(HIKE, dist),
            tiers: [{ at: 15, label: '15 miles' }, { at: 20, label: '20 miles' }, { at: 25, label: '25 miles' }, { at: 30, label: '30 miles' }]
        },
        {
            id: 'hikeclimb', name: 'Hiking climb in a day', focus: true, icon: '⛰️', color: '#66bb6a', unit: 'ft',
            items: actItems(HIKE, a => (a.e || 0) * FT),
            tiers: [{ at: 4000, label: '4,000 ft' }, { at: 5000, label: '5,000 ft' }, { at: 6000, label: '6,000 ft' }, { at: 7500, label: '7,500 ft' }, { at: 10000, label: '10,000 ft' }]
        },
        {
            // Multi-day bike tours from data/events.json (type tour), by their ride miles.
            id: 'tour', name: 'Bike touring', icon: '🚲', color: '#5c9dff', unit: 'mi', focus: true,
            items: () => state.events.filter(e => e.type === 'tour' && e.status !== 'goal').map(e => {
                const acts = (e.acts || []).map(id => state.byId.get(id)).filter(Boolean);
                const rides = acts.filter(a => RIDE.includes(a.t) || a.t === 'EBikeRide');
                const days = new Set(acts.map(a => a.d)).size;
                const mi = rides.reduce((n, a) => n + (a.di || 0), 0) / MI;
                return { v: mi, d: e.date, s: 0, id: acts[0] && acts[0].i, href: e.report, name: e.name, meta: `${days} days · ${num(mi)} mi by bike` };
            }),
            tiers: [{ at: 100, label: '100 mi tour' }, { at: 250, label: '250 mi tour' }, { at: 500, label: '500 mi tour' }, { at: 1000, label: '1,000 mi tour' }]
        },
        {
            id: 'ride', name: 'Cycling', focus: true, icon: '🚴', color: '#42a5f5', unit: 'mi', slack: true, items: actItems(RIDE, dist),
            tiers: [
                { at: 62.137, label: 'Metric century' }, { at: 100, label: 'Century' },
                { at: 124.274, label: '200K' }, { at: 186.411, label: '300K' }
            ]
        },
        {
            // Summits from Mountain Hunter (/summits/peaks), by the peak's height.
            id: 'alt', name: 'Highest summit', focus: true, icon: '🏔️', color: '#e0e0e0', unit: 'ft',
            items: () => state.summits.map(p => ({
                v: p.ele * FT, d: p.first.date, s: 0, id: p.first.actId, name: p.name,
                meta: `${num(p.ele * FT)} ft · ${p.first.actName || ''}`
            })),
            tiers: [{ at: 10000, label: '10,000 ft' }, { at: 14000, label: '14,000 ft' }, { at: 16000, label: '16,000 ft' }, { at: 18000, label: '18,000 ft' }, { at: 20000, label: '20,000 ft' }]
        },
        {
            id: 'climb', name: 'Climbing in one go', icon: '📈', color: '#ab47bc', unit: 'ft',
            items: actItems(null, a => (a.e || 0) * FT),
            tiers: [{ at: 5000, label: '5,000 ft' }, { at: 7500, label: '7,500 ft' }, { at: 10000, label: '10,000 ft' }, { at: 15000, label: '15,000 ft' }]
        },
        {
            id: 'run', name: 'Running', icon: '🏃', color: '#ff7043', unit: 'mi', slack: true, items: actItems(RUN, dist),
            tiers: [
                { at: 13.109, label: 'Half marathon' }, { at: 26.219, label: 'Marathon' }, { at: 31.069, label: '50K' },
                { at: 50, label: '50 miles' }, { at: 62.137, label: '100K' }, { at: 100, label: '100 miles' }
            ]
        },
        {
            id: 'swim', name: 'Swimming', icon: '🏊', color: '#26c6da', unit: 'mi', slack: true, items: actItems(SWIM, dist),
            tiers: [{ at: 1.2, label: '70.3 swim', sub: '1.2 mi' }, { at: 2.4, label: 'IRONMAN swim', sub: '2.4 mi' }, { at: 3.107, label: '5K swim', sub: '3.1 mi' }]
        },
        {
            id: 'long', name: 'Long days', icon: '⏱️', color: '#ffb300', unit: 'h',
            items: actItems(null, a => (a.m || 0) / 3600),
            tiers: [{ at: 6, label: '6 hours' }, { at: 12, label: '12 hours' }, { at: 24, label: '24 hours' }]
        }
    ];

    const EVENT_TYPES = {
        triathlon: { name: 'Triathlon', icon: '🏊', color: '#26c6da' },
        ultra: { name: 'Ultra', icon: '🏃', color: '#ff7043' },
        race: { name: 'Race', icon: '🏅', color: '#ffb300' },
        relay: { name: 'Relay', icon: '🤝', color: '#ec407a' },
        climb: { name: 'Climb', icon: '🏔️', color: '#ab47bc' },
        tour: { name: 'Bike tour', icon: '🚲', color: '#5c9dff' },
        route: { name: 'Route', icon: '🧭', color: '#26a69a' }
    };

    const state = { acts: [], byId: new Map(), summits: [], events: [], filter: 'all', results: [] };

    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const num = (n, d = 0) => Number(n).toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    function fmtDate(d) {
        if (!d) return '';
        const [y, m, day] = d.split('-').map(Number);
        if (!m) return String(y);
        return day ? `${MONTHS[m - 1]} ${day}, ${y}` : `${MONTHS[m - 1]} ${y}`;
    }
    function fmtTime(sec) {
        const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
        return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
    }
    const stravaUrl = id => `https://www.strava.com/activities/${id}`;
    const typeLabel = t => t.replace(/([a-z])([A-Z])/g, '$1 $2');

    function fmtValue(group, v) {
        if (group.unit === 'ft') return `${num(v)} ft`;
        if (group.unit === 'h') return fmtTime(v * 3600);
        return `${num(v, 1)} mi`;
    }

    // ---- milestones ----
    function actMeta(a) {
        const bits = [typeLabel(a.t)];
        if (a.di) bits.push(`${num(a.di / MI, 1)} mi`);
        if (a.e) bits.push(`${num(a.e * FT)} ft`);
        if (a.m) bits.push(fmtTime(a.m));
        return bits.join(' · ');
    }

    function cmpDate(a, b) {
        return a.d < b.d ? -1 : a.d > b.d ? 1 : (a.s || 0) - (b.s || 0);
    }

    function computeGroup(group) {
        const items = group.items().filter(x => x.v > 0 && x.d);
        const best = items.reduce((b, x) => (!b || x.v > b.v ? x : b), null);
        const tiers = group.tiers.map(t => {
            const need = group.slack ? t.at * DIST_SLACK : t.at;
            const hits = items.filter(x => x.v >= need).sort(cmpDate);
            return { ...t, hits, first: hits[0] || null };
        });
        const next = tiers.find(t => !t.hits.length) || null;
        return { group, tiers, best, next, earned: tiers.filter(t => t.hits.length) };
    }

    function discHtml(t) {
        return `<span class="badge-disc"><span class="badge-disc-label">${esc(t.label)}</span>${t.sub ? `<span class="badge-disc-sub">${esc(t.sub)}</span>` : ''}</span>`;
    }

    // Earned medals show when they were earned; how many times lives in the
    // pop-up, so hundreds of routine efforts never crowd the page.
    function renderMilestones() {
        const host = document.getElementById('badge-groups');
        const html = r => {
            const { group, tiers, earned, next } = r;
            if (!earned.length) return '';
            const medals = earned.map(t => `<button type="button" class="badge-medal" data-group="${group.id}" data-tier="${tiers.indexOf(t)}" style="--badge:${group.color}">
                    ${discHtml(t)}
                    <span class="badge-first">${fmtDate(t.first.d)}</span>
                </button>`).join('');
            const nextNote = next ? `<span class="badge-group-next">Next: ${esc(next.label)}</span>` : '<span class="badge-group-next badge-group-next--done">All earned</span>';
            return `<section class="badge-group" style="--badge:${group.color}">
                <h3><span aria-hidden="true">${group.icon}</span> ${esc(group.name)} ${nextNote}</h3>
                <div class="badge-row">${medals}</div>
            </section>`;
        };
        const now = state.results.filter(r => r.group.focus).map(html).join('');
        const before = state.results.filter(r => !r.group.focus).map(html).join('');
        host.innerHTML = now + (before ? `<h3 class="badge-chapter">Earlier chapters</h3>${before}` : '');
        host.querySelectorAll('button.badge-medal').forEach(btn => btn.addEventListener('click', () => {
            const r = state.results.find(x => x.group.id === btn.dataset.group);
            openTier(r.group, r.tiers[+btn.dataset.tier]);
        }));
    }

    // ---- pop-up ----
    function openDialog(title, sub, bodyHtml, color) {
        const dlg = document.getElementById('badge-dialog');
        dlg.style.setProperty('--badge', color || 'var(--primary-color)');
        dlg.querySelector('.badge-dialog-title').textContent = title;
        dlg.querySelector('.badge-dialog-sub').textContent = sub;
        dlg.querySelector('.badge-dialog-body').innerHTML = bodyHtml;
        dlg.showModal();
        if (typeof closeDialogOnBack === 'function') closeDialogOnBack(dlg);
        dlg.querySelector('.badge-dialog-body').scrollTop = 0;
    }

    function itemRow(x, extra) {
        const url = x.href || (x.id ? stravaUrl(x.id) : '#');
        return `<li><a href="${url}"${x.href ? '' : ' target="_blank" rel="noopener"'}>
            <span class="badge-act-date">${fmtDate(x.d)}</span>
            <span class="badge-act-name">${esc(x.name)}${extra ? ` <em>${esc(extra)}</em>` : ''}</span>
            <span class="badge-act-meta">${esc(x.meta)}</span>
        </a></li>`;
    }
    const actRow = a => itemRow({ id: a.i, d: a.d, name: a.n || 'Activity', meta: actMeta(a) });

    function openTier(group, tier) {
        // Biggest first: what went furthest past the tier leads.
        const hits = tier.hits.slice().sort((p, q) => q.v - p.v);
        const noun = group.id === 'alt' ? (hits.length === 1 ? 'summit' : 'summits') : group.id === 'tour' ? (hits.length === 1 ? 'tour' : 'tours') : (hits.length === 1 ? 'time' : 'times');
        openDialog(`${group.name}: ${tier.label}`,
            `${hits.length} ${noun} · first ${fmtDate(tier.first.d)}`,
            `<ol class="badge-acts">${hits.map(x => itemRow(x, x === tier.first ? 'First' : '')).join('')}</ol>`,
            group.color);
    }

    // ---- events ----
    function eventTotals(ids) {
        const acts = (ids || []).map(id => state.byId.get(id)).filter(Boolean);
        return {
            acts,
            di: acts.reduce((s, a) => s + (a.di || 0), 0),
            m: acts.reduce((s, a) => s + (a.m || 0), 0),
            e: acts.reduce((s, a) => s + (a.e || 0), 0)
        };
    }

    function statLine(t) {
        const bits = [];
        if (t.di) bits.push(`${num(t.di / MI, 1)} mi`);
        if (t.e * FT >= 100) bits.push(`${num(t.e * FT)} ft`);
        if (t.m) bits.push(fmtTime(t.m));
        return bits.join(' · ');
    }

    function monthsUntil(target) {
        const [y, m] = target.split('-').map(Number);
        const now = new Date();
        return (y - now.getFullYear()) * 12 + (m - 1 - now.getMonth());
    }

    // Up next: goals first (soonest target first), then the next tier of
    // every milestone group, closest to done first.
    function renderUpNext() {
        const goals = state.events.filter(e => e.status === 'goal')
            .sort((a, b) => (a.target || '9999') < (b.target || '9999') ? -1 : 1);
        const alt = state.results.find(r => r.group.id === 'alt');
        const highest = alt && alt.best;
        document.getElementById('badge-goals').innerHTML = goals.map(g => {
            const type = EVENT_TYPES[g.type] || EVENT_TYPES.route;
            let when = 'Someday';
            if (g.target) {
                const n = monthsUntil(g.target);
                when = `${fmtDate(g.target)}${n > 0 ? ` · in ${n} month${n === 1 ? '' : 's'}` : ''}`;
            }
            const tries = (g.attempts || []).map(t => {
                const acts = (t.acts || []).map(id => state.byId.get(id)).filter(Boolean);
                const link = acts[0] ? ` <a href="${stravaUrl(acts[0].i)}" target="_blank" rel="noopener">Strava</a>` : '';
                return `<li>Tried ${fmtDate(t.date)}${t.note ? `: ${esc(t.note)}` : ''}${link}</li>`;
            }).join('');
            // A summit higher than anything climbed so far: how close the highest is.
            let reach = '';
            if (g.summit_ft && highest && highest.v < g.summit_ft) {
                const pct = Math.round(highest.v / g.summit_ft * 100);
                reach = `<div class="badge-progress" style="--pct:${pct}%"><span></span></div>
                    <p class="badge-goal-reach">Highest so far: ${esc(highest.name)}, ${num(highest.v)} ft · ${esc(g.name)} is ${num(g.summit_ft)} ft</p>`;
            } else if (g.summit_ft) {
                reach = `<p class="badge-goal-reach">${num(g.summit_ft)} ft</p>`;
            }
            return `<article class="badge-goal" style="--badge:${type.color}">
                <p class="badge-goal-kicker">${g.target ? 'Up next' : 'Goal'} · ${esc(type.name)}</p>
                <h3>${esc(g.name)}</h3>
                <p class="badge-goal-when">${esc(when)}${g.place ? ` · ${esc(g.place)}` : ''}</p>
                ${reach}
                ${tries ? `<ul class="badge-goal-tries">${tries}</ul>` : ''}
                ${g.report ? `<a class="badge-link" href="${esc(g.report)}">Trip report →</a>` : ''}
            </article>`;
        }).join('');

        const next = state.results.filter(r => r.next && r.group.focus).map(r => {
            const best = r.best ? r.best.v : 0;
            return { r, best, pct: Math.min(99, Math.floor(best / r.next.at * 100)) };
        }).sort((a, b) => b.pct - a.pct);
        document.getElementById('badge-next').innerHTML = next.map(({ r, best, pct }) => {
            const goal = goals.find(g => g.summit_ft && r.group.id === 'alt' && g.summit_ft >= r.next.at);
            return `<li style="--badge:${r.group.color}">
                <span class="badge-next-icon" aria-hidden="true">${r.group.icon}</span>
                <div class="badge-next-main">
                    <p><strong>${esc(r.next.label)}</strong> <span>${esc(r.group.name)}</span></p>
                    <div class="badge-progress" style="--pct:${pct}%"><span></span></div>
                    <p class="badge-next-best">Best ${r.best ? esc(fmtValue(r.group, best)) : '—'}${goal ? ` · ${esc(goal.name)} would earn it` : ''}</p>
                </div>
                <span class="badge-next-pct">${pct}%</span>
            </li>`;
        }).join('');
    }

    function renderFilters() {
        const done = state.events.filter(e => e.status !== 'goal');
        const counts = {};
        done.forEach(e => { counts[e.type] = (counts[e.type] || 0) + 1; });
        const pills = [['all', 'All', done.length]].concat(
            Object.keys(EVENT_TYPES).filter(k => counts[k]).map(k => [k, EVENT_TYPES[k].name, counts[k]]));
        const host = document.getElementById('event-filters');
        host.innerHTML = pills.map(([k, name, n]) =>
            `<button type="button" class="badge-pill" data-type="${k}" aria-pressed="${state.filter === k}">${esc(name)} <span>${n}</span></button>`).join('');
        host.querySelectorAll('.badge-pill').forEach(b => b.addEventListener('click', () => {
            state.filter = b.dataset.type;
            renderFilters();
            renderEvents();
        }));
        document.getElementById('stat-events').textContent = done.length;
    }

    function renderEvents() {
        const list = state.events.filter(e => e.status !== 'goal' && (state.filter === 'all' || e.type === state.filter))
            .sort((a, b) => (a.date < b.date ? 1 : -1));
        const host = document.getElementById('event-list');
        let year = null;
        host.innerHTML = list.map(ev => {
            const type = EVENT_TYPES[ev.type] || EVENT_TYPES.route;
            const t = eventTotals(ev.acts);
            const y = ev.date.slice(0, 4);
            const head = y !== year ? `<li class="badge-year">${y}</li>` : '';
            year = y;
            const stats = statLine(t);
            return `${head}<li class="badge-event" style="--badge:${type.color}">
                <button type="button" class="badge-event-open" data-id="${esc(ev.id)}" aria-label="${esc(ev.name)}: activities"></button>
                <span class="badge-event-icon" aria-hidden="true">${type.icon}</span>
                <div class="badge-event-main">
                    <p class="badge-event-kicker">${esc(type.name)} · ${fmtDate(ev.date)}${ev.place ? ` · ${esc(ev.place)}` : ''}</p>
                    <h3>${esc(ev.name)}</h3>
                    ${stats ? `<p class="badge-event-stats">${esc(stats)}</p>` : ''}
                </div>
                ${ev.report ? `<a class="badge-link badge-event-report" href="${esc(ev.report)}">Trip report →</a>` : ''}
            </li>`;
        }).join('');
        host.querySelectorAll('.badge-event-open').forEach(b => b.addEventListener('click', () => openEvent(b.dataset.id)));
    }

    function openEvent(id) {
        const ev = state.events.find(e => e.id === id);
        const type = EVENT_TYPES[ev.type] || EVENT_TYPES.route;
        const t = eventTotals(ev.acts);
        const stats = statLine(t);
        const body = (t.acts.length
            ? `<ol class="badge-acts">${t.acts.map(a => actRow(a)).join('')}</ol>`
            : '<p class="badge-empty">No Strava activity linked.</p>')
            + (ev.note ? `<p class="badge-dialog-note">${esc(ev.note)}</p>` : '')
            + (ev.report ? `<a class="badge-link" href="${esc(ev.report)}">Trip report →</a>` : '');
        openDialog(ev.name, [type.name, fmtDate(ev.date), ev.place, stats].filter(Boolean).join(' · '), body, type.color);
    }

    // ---- load ----
    async function load() {
        const dlg = document.getElementById('badge-dialog');
        dlg.querySelector('.badge-dialog-close').addEventListener('click', () => dlg.close());
        dlg.addEventListener('click', e => { if (e.target === dlg) dlg.close(); });

        const getJson = url => fetch(url).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); });
        const [eventsRes, actsRes, peaksRes] = await Promise.allSettled([
            getJson('data/events.json'),
            getJson(`${WORKER}/activities/all`),
            getJson(`${WORKER}/summits/peaks`)
        ]);
        if (peaksRes.status === 'fulfilled') {
            state.summits = (peaksRes.value.peaks || []).filter(p => p.ele && p.first && p.first.date);
        }
        if (actsRes.status === 'fulfilled') {
            const d = actsRes.value;
            state.acts = (d.slim || []).concat(d.indoor || []);
            state.acts.forEach(a => state.byId.set(a.i, a));
        }
        state.events = eventsRes.status === 'fulfilled' ? (eventsRes.value.events || []) : [];

        state.results = GROUPS.map(computeGroup);
        document.getElementById('stat-badges').textContent = state.results.reduce((n, r) => n + r.earned.length, 0);
        document.getElementById('stat-goals').textContent = state.events.filter(e => e.status === 'goal').length;
        renderUpNext();
        renderFilters();
        renderEvents();
        if (state.acts.length) {
            renderMilestones();
        } else {
            document.getElementById('badge-groups').innerHTML = '<p class="badge-empty">Couldn’t load Strava activities. Try again later.</p>';
        }
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load);
    else load();
})();

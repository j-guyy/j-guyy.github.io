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

    // One row of medals per group. value(a) gives the activity's number in
    // the group's unit; a tier is earned by any activity reaching `at`.
    const GROUPS = [
        {
            id: 'run', name: 'Running', icon: '🏃', color: '#ff7043', types: RUN, unit: 'mi',
            value: a => a.di / MI, slack: true,
            tiers: [
                // No 5K / 10K: hundreds of everyday runs reach them, so they say nothing.
                { at: 13.109, label: 'Half marathon' },
                { at: 26.219, label: 'Marathon' }, { at: 31.069, label: '50K' }, { at: 50, label: '50 miles' },
                { at: 62.137, label: '100K' }, { at: 100, label: '100 miles' }
            ]
        },
        {
            id: 'ride', name: 'Cycling', icon: '🚴', color: '#42a5f5', types: RIDE, unit: 'mi',
            value: a => a.di / MI, slack: true,
            tiers: [
                { at: 50, label: '50 miles' }, { at: 62.137, label: 'Metric century' },
                { at: 100, label: 'Century' }, { at: 124.274, label: '200K' }, { at: 186.411, label: '300K' }
            ]
        },
        {
            id: 'hike', name: 'Hiking', icon: '🥾', color: '#8bc34a', types: HIKE, unit: 'mi',
            value: a => a.di / MI, slack: true,
            tiers: [{ at: 10, label: '10 miles' }, { at: 15, label: '15 miles' }, { at: 20, label: '20 miles' }, { at: 25, label: '25 miles' }, { at: 30, label: '30 miles' }]
        },
        {
            id: 'swim', name: 'Swimming', icon: '🏊', color: '#26c6da', types: SWIM, unit: 'mi',
            value: a => a.di / MI, slack: true,
            tiers: [{ at: 1, label: '1 mile' }, { at: 1.2, label: '70.3 swim', sub: '1.2 mi' }, { at: 2.4, label: 'IRONMAN swim', sub: '2.4 mi' }, { at: 3.107, label: '5K swim', sub: '3.1 mi' }]
        },
        {
            id: 'climb', name: 'Climbing in one go', icon: '⛰️', color: '#ab47bc', unit: 'ft',
            types: null, value: a => (a.e || 0) * FT,
            tiers: [{ at: 3000, label: '3,000 ft' }, { at: 5000, label: '5,000 ft' }, { at: 7500, label: '7,500 ft' }, { at: 10000, label: '10,000 ft' }, { at: 15000, label: '15,000 ft' }, { at: 20000, label: '20,000 ft' }]
        },
        {
            id: 'long', name: 'Long days', icon: '⏱️', color: '#ffb300', unit: 'h',
            types: null, value: a => (a.m || 0) / 3600,
            tiers: [{ at: 4, label: '4 hours' }, { at: 8, label: '8 hours' }, { at: 12, label: '12 hours' }, { at: 24, label: '24 hours' }]
        }
    ];

    const EVENT_TYPES = {
        triathlon: { name: 'Triathlon', icon: '🏊', color: '#26c6da' },
        ultra: { name: 'Ultra', icon: '🏃', color: '#ff7043' },
        race: { name: 'Race', icon: '🏅', color: '#ffb300' },
        relay: { name: 'Relay', icon: '🤝', color: '#ec407a' },
        climb: { name: 'Climb', icon: '🏔️', color: '#ab47bc' },
        route: { name: 'Route', icon: '🧭', color: '#42a5f5' }
    };

    const state = { acts: [], byId: new Map(), events: [], filter: 'all' };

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
    function groupActs(group) {
        return state.acts.filter(a => group.types ? group.types.includes(a.t) : !NOT_EFFORT.includes(a.t));
    }

    function computeGroup(group) {
        const acts = groupActs(group).map(a => ({ a, v: group.value(a) })).filter(x => x.v > 0);
        const best = acts.reduce((b, x) => (!b || x.v > b.v ? x : b), null);
        const tiers = group.tiers.map(t => {
            const need = group.slack ? t.at * DIST_SLACK : t.at;
            const hits = acts.filter(x => x.v >= need).sort((p, q) => cmpDate(p.a, q.a));
            return { ...t, hits, first: hits[0] ? hits[0].a : null };
        });
        return { group, tiers, best };
    }

    function cmpDate(a, b) {
        return a.d < b.d ? -1 : a.d > b.d ? 1 : (a.s || 0) - (b.s || 0);
    }

    function renderMilestones() {
        const host = document.getElementById('badge-groups');
        const results = GROUPS.map(computeGroup);
        let earned = 0;
        host.innerHTML = results.map(({ group, tiers, best }) => {
            const got = tiers.filter(t => t.hits.length);
            earned += got.length;
            const next = tiers.find(t => !t.hits.length);
            if (!got.length && !next) return '';
            const medals = got.map(t => {
                const idx = tiers.indexOf(t);
                return `<button type="button" class="badge-medal" data-group="${group.id}" data-tier="${idx}" style="--badge:${group.color}">
                    <span class="badge-disc"><span class="badge-disc-label">${esc(t.label)}</span>${t.sub ? `<span class="badge-disc-sub">${esc(t.sub)}</span>` : ''}</span>
                    <span class="badge-count">${t.hits.length > 1 ? `×${t.hits.length}` : 'Once'}</span>
                    <span class="badge-first">${fmtDate(t.first.d)}</span>
                </button>`;
            }).join('');
            const nextHtml = next ? `<div class="badge-medal badge-medal--next" style="--badge:${group.color}" title="Your best so far: ${best ? esc(fmtValue(group, best.v)) : 'none yet'}">
                    <span class="badge-disc"><span class="badge-disc-label">${esc(next.label)}</span>${next.sub ? `<span class="badge-disc-sub">${esc(next.sub)}</span>` : ''}</span>
                    <span class="badge-count">Next</span>
                    <span class="badge-first">Best ${best ? esc(fmtValue(group, best.v)) : '—'}</span>
                </div>` : '';
            return `<section class="badge-group" style="--badge:${group.color}">
                <h3><span aria-hidden="true">${group.icon}</span> ${esc(group.name)} <span class="badge-group-count">${got.length} of ${tiers.length}</span></h3>
                <div class="badge-row">${medals}${nextHtml}</div>
            </section>`;
        }).join('');
        host.querySelectorAll('button.badge-medal').forEach(btn => btn.addEventListener('click', () => {
            const r = results.find(x => x.group.id === btn.dataset.group);
            openTier(r.group, r.tiers[+btn.dataset.tier]);
        }));
        document.getElementById('stat-badges').textContent = earned;
        state.results = results;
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

    function actRow(a, extra) {
        const bits = [typeLabel(a.t)];
        if (a.di) bits.push(`${num(a.di / MI, 1)} mi`);
        if (a.e) bits.push(`${num(a.e * FT)} ft`);
        if (a.m) bits.push(fmtTime(a.m));
        return `<li><a href="${stravaUrl(a.i)}" target="_blank" rel="noopener">
            <span class="badge-act-date">${fmtDate(a.d)}</span>
            <span class="badge-act-name">${esc(a.n || 'Activity')}${extra ? ` <em>${esc(extra)}</em>` : ''}</span>
            <span class="badge-act-meta">${esc(bits.join(' · '))}</span>
        </a></li>`;
    }

    function openTier(group, tier) {
        // Biggest first: the activities that went furthest past the tier lead.
        const hits = tier.hits.slice().sort((p, q) => q.v - p.v);
        const firstId = tier.first.i;
        openDialog(`${group.name}: ${tier.label}`,
            `${hits.length} ${hits.length === 1 ? 'time' : 'times'} · first ${fmtDate(tier.first.d)}`,
            `<ol class="badge-acts">${hits.map(x => actRow(x.a, x.a.i === firstId ? 'First' : '')).join('')}</ol>`,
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

    function renderGoals() {
        const goals = state.events.filter(e => e.status === 'goal')
            .sort((a, b) => (a.target || '9999') < (b.target || '9999') ? -1 : 1);
        const host = document.getElementById('badge-goals');
        if (!goals.length) { host.hidden = true; return; }
        host.innerHTML = goals.map(g => {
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
            return `<article class="badge-goal" style="--badge:${type.color}">
                <p class="badge-goal-kicker">${g.target ? 'Up next' : 'Goal'} · ${esc(type.name)}</p>
                <h3>${esc(g.name)}</h3>
                <p class="badge-goal-when">${esc(when)}${g.place ? ` · ${esc(g.place)}` : ''}</p>
                ${g.note ? `<p class="badge-goal-note">${esc(g.note)}</p>` : ''}
                ${tries ? `<ul class="badge-goal-tries">${tries}</ul>` : ''}
                ${g.report ? `<a class="badge-link" href="${esc(g.report)}">Trip report →</a>` : ''}
            </article>`;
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

        const [eventsRes, actsRes] = await Promise.allSettled([
            fetch('data/events.json').then(r => r.json()),
            fetch(`${WORKER}/activities/all`).then(r => { if (!r.ok) throw new Error(r.status); return r.json(); })
        ]);
        if (actsRes.status === 'fulfilled') {
            const d = actsRes.value;
            state.acts = (d.slim || []).concat(d.indoor || []);
            state.acts.forEach(a => state.byId.set(a.i, a));
        }
        state.events = eventsRes.status === 'fulfilled' ? (eventsRes.value.events || []) : [];

        renderGoals();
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

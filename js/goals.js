// Weekly Goals — the app's #goals screen and its Home card (/app/ only).
//
// Weekly targets for time, distance and climbing per sport (run, ride, hike,
// strength), checked against the activities strava.js already loaded: the GPS
// ones (`currentSlim`) plus the ones without GPS that the worker keeps beside
// them (`currentIndoor`: treadmill runs, trainer rides, weight training). Weeks
// run Monday to Sunday on each activity's local date, as Strava's own weekly
// totals do.
//
// Only the targets are stored (worker KV `strava_goals` via /goals/all and
// /goals/save, the owner's login; a copy in localStorage `app_weekly_goals`
// for offline and logged-out use). Until targets are saved the screen suggests
// some from the last GOAL_BASE_WEEKS full weeks. A week is hit when every
// target set for it is met; the streak counts hit weeks back from last week,
// plus this week once it is hit.
//
// Targets are kept as a history of changes (`goalState.history`, [{ from,
// goals }] oldest first): a change applies from the week it is given to start
// (this week, next week or an earlier one) onward, and every week before it
// keeps the targets it had, so raising a goal doesn't turn past hit weeks into
// misses. The first entry's `from` is '': it covers every week before the
// next change. Saving "every week" replaces the whole history.
//
// Strength is time only for now (Strava's Weight Training / Workout
// activities). Lifting detail (sets, reps, volume) lives in FitNotes; a
// FitNotes CSV import can later add set-based targets as more GOAL_METRICS on
// the strength row.

const GOALS_STORE_KEY = 'app_weekly_goals';
const GOAL_BASE_WEEKS = 12;   // weeks the suggested targets are averaged over
const GOAL_HISTORY_WEEKS = 12;
// A missed week at or above this share of every target combined is a near
// miss: it shades almost green and says so, so a strong week that fell a few
// minutes short doesn't look like a failure.
const GOAL_NEAR_MISS = 0.9;

const GOAL_SPORTS = [
    { key: 'run', label: 'Run', icon: '🏃', types: ['Run', 'TrailRun', 'VirtualRun'], metrics: ['time', 'dist'] },
    { key: 'ride', label: 'Ride', icon: '🚴', types: ['Ride', 'GravelRide', 'MountainBikeRide', 'VirtualRide', 'Handcycle', 'Velomobile'], metrics: ['time'],
      note: 'Time only: road, gravel, MTB and trainer rides' },
    { key: 'hike', label: 'Hike', icon: '🥾', types: ['Hike', 'Snowshoe'], metrics: ['time', 'dist'] },
    // One climbing goal for everything on foot or skis: run and hike vert
    // count here rather than on their own cards, with Nordic and backcountry
    // ski climbing.
    { key: 'climb', label: 'Foot & Ski Vert', icon: '⛰️', note: 'Run, trail run, hike, snowshoe, Nordic and backcountry ski',
      types: ['Run', 'TrailRun', 'VirtualRun', 'Hike', 'Snowshoe', 'NordicSki', 'BackcountrySki'], metrics: ['vert'] },
    { key: 'strength', label: 'Strength', icon: '🏋️', note: 'Weight Training and Workout time on Strava', types: ['WeightTraining', 'Workout', 'Crossfit'], metrics: ['time'] },
];
// Sport type → every goal it counts toward (a run counts for Run and for
// Foot & Ski Vert).
const GOAL_TYPE_SPORT = {};
for (const s of GOAL_SPORTS) for (const t of s.types) (GOAL_TYPE_SPORT[t] ||= []).push(s.key);
const GOAL_TYPE_ICONS = { NordicSki: '⛷️', BackcountrySki: '⛷️' };

// Each metric: its unit, how to read it off an activity, the step suggested
// targets are rounded to, and how to show a value.
const GOAL_METRICS = {
    time: { label: 'Time', unit: 'h', of: a => (a.m || 0) / 3600, step: 0.5, fmt: v => goalHours(v) },
    dist: { label: 'Distance', unit: 'mi', of: a => (a.di || 0) / 1609.344, step: 5, fmt: v => `${goalNum(v, v < 10 ? 1 : 0)} mi` },
    vert: { label: 'Vert', unit: 'ft', of: a => (a.e || 0) * 3.28084, step: 500, fmt: v => `${goalNum(v, 0)} ft` },
};

const goalState = {
    history: [],        // [{ from: Monday YYYY-MM-DD or '', goals: { run: { time, dist }, … } }], oldest first
    source: 'none',     // 'saved' (worker), 'local' (this device only), 'suggested'
    week: null,         // Monday (YYYY-MM-DD) of the week shown; null = this week
    editing: false,
    loaded: false,
    saving: false,
    message: '',
    openCards: new Set(),   // goal cards whose activity breakdown is open
};

function goalNum(v, digits) {
    return Number(v).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function goalHours(h) {
    const mins = Math.round(h * 60);
    if (mins < 60) return `${mins} min`;
    const hh = Math.floor(mins / 60), mm = mins % 60;
    return mm ? `${hh}h ${String(mm).padStart(2, '0')}m` : `${hh}h`;
}

function goalEsc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ── Weeks ────────────────────────────────────────────────────────────────────

function goalIsoDate(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function goalParseDate(s) {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d);
}

// Monday of the week holding a local date string.
function goalWeekOf(dateStr) {
    const d = goalParseDate(dateStr);
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return goalIsoDate(d);
}

function goalAddDays(dateStr, n) {
    const d = goalParseDate(dateStr);
    d.setDate(d.getDate() + n);
    return goalIsoDate(d);
}

function goalThisWeek() { return goalWeekOf(goalIsoDate(new Date())); }

function goalWeekLabel(monday) {
    const a = goalParseDate(monday), b = goalParseDate(goalAddDays(monday, 6));
    const mo = d => d.toLocaleDateString(undefined, { month: 'short' });
    return a.getMonth() === b.getMonth()
        ? `${mo(a)} ${a.getDate()}–${b.getDate()}`
        : `${mo(a)} ${a.getDate()} – ${mo(b)} ${b.getDate()}`;
}

// ── Totals ───────────────────────────────────────────────────────────────────

function goalActivities() {
    const slim = typeof currentSlim !== 'undefined' ? currentSlim : [];
    const indoor = typeof currentIndoor !== 'undefined' ? currentIndoor : [];
    return slim.concat(indoor);
}

// week Monday → { sport → { time, dist, vert, acts: [] } }
function goalWeeklyTotals() {
    const weeks = new Map();
    for (const a of goalActivities()) {
        const sports = GOAL_TYPE_SPORT[a.t];
        if (!sports || !a.d) continue;
        const wk = goalWeekOf(a.d);
        if (!weeks.has(wk)) weeks.set(wk, {});
        const w = weeks.get(wk);
        for (const sport of sports) {
            const t = w[sport] || (w[sport] = { time: 0, dist: 0, vert: 0, acts: [] });
            for (const [k, m] of Object.entries(GOAL_METRICS)) t[k] += m.of(a);
            t.acts.push(a);
        }
    }
    return weeks;
}

// Targets from the average of the last GOAL_BASE_WEEKS full weeks, rounded
// down to each metric's step; a sport done in under a third of those weeks gets
// no target (a one-off swim shouldn't become a weekly goal).
function goalSuggest(weeks) {
    const thisWeek = goalThisWeek();
    const out = {};
    for (const s of GOAL_SPORTS) {
        const sums = { time: 0, dist: 0, vert: 0 };
        let active = 0;
        for (let i = 1; i <= GOAL_BASE_WEEKS; i++) {
            const t = weeks.get(goalAddDays(thisWeek, -7 * i))?.[s.key];
            if (!t) continue;
            active++;
            for (const k of s.metrics) sums[k] += t[k];
        }
        const g = {};
        if (active >= GOAL_BASE_WEEKS / 3) {
            for (const k of s.metrics) {
                const step = GOAL_METRICS[k].step;
                const v = Math.floor(sums[k] / GOAL_BASE_WEEKS / step) * step;
                if (v > 0) g[k] = v;
            }
        }
        out[s.key] = g;
    }
    return out;
}

// Each target set for a sport, with the week's progress towards it.
function goalRows(sport, totals, targets) {
    const g = targets?.[sport.key] || {};
    return sport.metrics.filter(k => g[k] > 0).map(k => {
        const done = totals?.[k] || 0;
        return { key: k, target: g[k], done, pct: Math.min(1, done / g[k]) };
    });
}

// A week's outcome: per sport { rows, hit, pct } and overall { hit, met, total,
// pct, near }. pct averages every target's progress (each capped at 100%), so
// one target 11 minutes short still scores ~99%.
function goalWeekResult(totalsForWeek, targets) {
    const sports = {};
    let met = 0, total = 0, sum = 0;
    for (const s of GOAL_SPORTS) {
        const rows = goalRows(s, totalsForWeek?.[s.key], targets);
        if (!rows.length) continue;
        const hitRows = rows.filter(r => r.done >= r.target).length;
        met += hitRows;
        total += rows.length;
        sum += rows.reduce((n, r) => n + r.pct, 0);
        sports[s.key] = {
            rows,
            hit: hitRows === rows.length,
            pct: rows.reduce((n, r) => n + r.pct, 0) / rows.length,
        };
    }
    const hit = total > 0 && met === total;
    const pct = total ? sum / total : 0;
    return { sports, met, total, hit, pct, near: !hit && pct >= GOAL_NEAR_MISS };
}

// Hit weeks in a row back from last week (+ this week once it is hit), and the
// longest run since the first week with an activity.
function goalStreaks(weeks, targetsFor) {
    const thisWeek = goalThisWeek();
    const keys = [...weeks.keys()].sort();
    if (!keys.length) return { current: 0, best: 0 };
    const hitWeek = wk => goalWeekResult(weeks.get(wk), targetsFor(wk)).hit;

    let current = hitWeek(thisWeek) ? 1 : 0;
    for (let wk = goalAddDays(thisWeek, -7); wk >= keys[0] && hitWeek(wk); wk = goalAddDays(wk, -7)) current++;

    let best = 0, run = 0;
    for (let wk = keys[0]; wk <= thisWeek; wk = goalAddDays(wk, 7)) {
        run = hitWeek(wk) ? run + 1 : 0;
        if (run > best) best = run;
    }
    return { current, best };
}

// ── Load / save ──────────────────────────────────────────────────────────────

// Targets saved before vert moved to Foot & Ski Vert (run.vert / hike.vert)
// become one climb target, their sum. Then any metric a sport no longer has
// is dropped (Ride became time only: trainer rides log no distance or vert).
function goalMigrate(t) {
    if (!t) return t;
    let out = t;
    if (!t.climb) {
        out = { ...t, climb: {} };
        const sum = (t.run?.vert || 0) + (t.hike?.vert || 0);
        if (sum > 0) out.climb.vert = sum;
    }
    const pruned = {};
    for (const s of GOAL_SPORTS) {
        if (!out[s.key]) continue;
        pruned[s.key] = {};
        for (const k of s.metrics) if (out[s.key][k] != null) pruned[s.key][k] = out[s.key][k];
    }
    return pruned;
}

function goalHasTargets(t) {
    return Boolean(t) && GOAL_SPORTS.some(s => Object.values(t[s.key] || {}).some(v => v > 0));
}

// A stored record → its history, oldest first. Records saved before targets
// had start weeks ({ goals } only) become one entry that covers every week.
function goalRecordHistory(rec) {
    if (!rec) return [];
    const list = Array.isArray(rec.history) ? rec.history
        : rec.goals ? [{ from: '', goals: rec.goals }] : [];
    return list.filter(h => h && h.goals)
        .map(h => ({ from: h.from || '', goals: goalMigrate(h.goals) }))
        .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
}

function goalHasHistory(history) {
    return history.some(h => goalHasTargets(h.goals));
}

// The targets in effect for a week (Monday): the latest change that starts on
// or before it; a week before every change takes the first one.
function goalTargetsAt(history, wk) {
    let cur = history[0]?.goals || null;
    for (const h of history) if (h.from <= wk) cur = h.goals;
    return cur;
}

// The history after a change that starts the week `from` ('' = every week):
// changes starting that week or later are replaced, earlier ones stay. A
// change equal to the targets already in effect adds nothing.
function goalApplyChange(history, from, goals) {
    const kept = from ? history.filter(h => h.from < from) : [];
    if (!kept.length) return [{ from: '', goals }];
    const prev = kept[kept.length - 1].goals;
    if (JSON.stringify(goalMigrate(prev)) === JSON.stringify(goalMigrate(goals))) return kept;
    return kept.concat({ from, goals });
}

function goalReadLocal() {
    try { return JSON.parse(localStorage.getItem(GOALS_STORE_KEY) || 'null'); } catch { return null; }
}

function goalWriteLocal(record) {
    try { localStorage.setItem(GOALS_STORE_KEY, JSON.stringify(record)); } catch { /* storage blocked */ }
}

async function loadGoals() {
    let remote = null;
    try {
        const res = await fetch(`${WORKER_URL}/goals/all`);
        if (res.ok) remote = await res.json();
    } catch { /* offline — the local copy stands in */ }
    const local = goalReadLocal();
    const remoteHistory = goalRecordHistory(remote);
    const localHistory = goalRecordHistory(local);
    if (goalHasHistory(remoteHistory) && (!local?.savedAt || (remote.savedAt || 0) >= local.savedAt)) {
        goalState.history = remoteHistory;
        goalState.source = 'saved';
        goalWriteLocal({ history: remoteHistory, savedAt: remote.savedAt, synced: true });
    } else if (goalHasHistory(localHistory)) {
        goalState.history = localHistory;
        goalState.source = local.synced ? 'saved' : 'local';
    }
    goalState.loaded = true;
    renderGoals();
}

// Save targets that start the week `from` ('' = every week).
async function saveGoals(targets, from) {
    const history = goalApplyChange(goalState.history, from, targets);
    const savedAt = Date.now();
    goalWriteLocal({ history, savedAt, synced: false });
    goalState.history = history;
    goalState.source = 'local';
    goalState.message = '';
    if (typeof isLoggedIn === 'function' && isLoggedIn() && typeof adminPost === 'function') {
        goalState.saving = true;
        renderGoals();
        try {
            const res = await adminPost('/goals/save', { history });
            if (res.ok) {
                const body = await res.json();
                const saved = goalRecordHistory(body);
                goalWriteLocal({ history: saved, savedAt: body.savedAt, synced: true });
                goalState.history = saved;
                goalState.source = 'saved';
            } else {
                goalState.message = `Saved on this phone only (the server answered ${res.status}).`;
            }
        } catch {
            goalState.message = 'Saved on this phone only — it will need saving again online.';
        }
        goalState.saving = false;
    } else {
        goalState.message = 'Saved on this phone. Log in (Sync now on Home) to keep goals on every device.';
    }
    renderGoals();
}

// ── Render ───────────────────────────────────────────────────────────────────

// Week (Monday) → the targets it is judged against: its own from the saved
// history, or the suggested ones for every week until targets are saved.
function goalTargetsResolver(weeks) {
    if (goalHasHistory(goalState.history)) return wk => goalTargetsAt(goalState.history, wk);
    const suggested = goalSuggest(weeks);
    return () => suggested;
}

// "Dec 22" for a week's Monday.
function goalShortDate(monday) {
    return goalParseDate(monday).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// "Run 4h · 20 mi · Ride 3h" — one set of targets on a line.
function goalSummary(goals) {
    const bits = GOAL_SPORTS.map(s => {
        const vals = s.metrics.filter(k => goals?.[s.key]?.[k] > 0).map(k => GOAL_METRICS[k].fmt(goals[s.key][k]));
        return vals.length ? `${s.icon} ${vals.join(' · ')}` : '';
    }).filter(Boolean);
    return bits.length ? bits.join('&ensp;') : 'No targets';
}

// Progress colour for a share short of 100%: faint amber at the start, full
// amber at half way, then shading towards the goal green as it gets closer, so
// 97% reads as nearly there rather than as a miss. A hit uses the solid green.
const GOAL_AMBER = [224, 168, 74];
const GOAL_GREEN = [61, 220, 132];
function goalShade(pct) {
    if (!(pct > 0)) return '';
    if (pct < 0.5) return `rgba(${GOAL_AMBER.join(', ')}, ${(0.25 + 0.6 * pct).toFixed(2)})`;
    const t = Math.min(1, (pct - 0.5) / 0.5) ** 1.5;
    const c = GOAL_AMBER.map((a, i) => Math.round(a + (GOAL_GREEN[i] - a) * t));
    return `rgba(${c.join(', ')}, ${(0.55 + 0.3 * t).toFixed(2)})`;
}

// Bars sit right beside full ones, so an unfinished bar only warms from amber
// to yellow and never reaches the goal green: that is kept for a hit.
const GOAL_YELLOW = [214, 208, 74];
function goalBarColor(pct) {
    const t = Math.min(1, Math.max(0, (pct - 0.5) / 0.5));
    return `rgb(${GOAL_AMBER.map((a, i) => Math.round(a + (GOAL_YELLOW[i] - a) * t)).join(', ')})`;
}

function goalBar(pct, hit) {
    const w = Math.round(pct * 1000) / 10;
    const shade = hit || !(pct > 0) ? '' : goalBarColor(pct);
    return `<div class="goal-track"><div class="goal-fill${hit ? ' hit' : ''}" style="width:${Math.max(w, pct > 0 ? 2 : 0)}%${shade ? `;background:${shade}` : ''}"></div></div>`;
}

// "5 of 6 goals hit · 99%", led by "Near miss" when it was that close.
function goalMissText(result) {
    const text = `${result.met} of ${result.total} goals hit · ${Math.floor(result.pct * 100)}%`;
    return result.near ? `<span class="goal-near-tag">Near miss</span> ${text}` : text;
}

function goalActRow(a) {
    const sport = GOAL_SPORTS.find(s => s.key === GOAL_TYPE_SPORT[a.t]?.[0]);
    const icon = GOAL_TYPE_ICONS[a.t] || sport?.icon;
    const bits = [];
    if (a.di > 0) bits.push(GOAL_METRICS.dist.fmt(GOAL_METRICS.dist.of(a)));
    if (a.m > 0) bits.push(goalHours(a.m / 3600));
    if (a.e > 0) bits.push(GOAL_METRICS.vert.fmt(GOAL_METRICS.vert.of(a)));
    const day = goalParseDate(a.d).toLocaleDateString(undefined, { weekday: 'short' });
    return `<li><a href="https://www.strava.com/activities/${encodeURIComponent(a.i)}" target="_blank" rel="noopener">
        <span class="goal-act-day">${day}</span>
        <span class="goal-act-name">${icon ? icon + ' ' : ''}${goalEsc(a.n || typeLabel(a.t))}</span>
        <span class="goal-act-stats">${bits.join(' · ')}</span></a></li>`;
}

// A goal card's activities and what each added to the week: one row per
// activity, biggest contribution to the card's first target first, with its
// amount and share of the week's total for every target the card has, and a
// bar for the first one. Collapsed under "N activities"; which cards are open
// is kept across re-renders (a sync re-renders the screen).
function goalContrib(sport, rows, t, wk) {
    const acts = t?.acts || [];
    const n = acts.length;
    const count = n === 1 ? '1 activity' : `${n} activities`;
    if (!n) return `<p class="goal-card-count">${count}</p>`;
    const keys = rows.map(r => r.key);
    const main = keys[0];
    const of = GOAL_METRICS[main].of;
    const sorted = acts.slice().sort((a, b) => of(b) - of(a)
        || (a.d === b.d ? (a.s || 0) - (b.s || 0) : a.d < b.d ? -1 : 1));
    const share = (v, k) => (t[k] > 0 ? v / t[k] : 0);
    const items = sorted.map(a => {
        const icon = GOAL_TYPE_ICONS[a.t] || GOAL_SPORTS.find(x => x.types.includes(a.t) && x.key !== 'climb')?.icon || sport.icon;
        const day = goalParseDate(a.d).toLocaleDateString(undefined, { weekday: 'short' });
        const vals = keys.map(k => {
            const v = GOAL_METRICS[k].of(a);
            const pct = Math.round(share(v, k) * 100);
            return `<span class="goal-contrib-val${v > 0 ? '' : ' zero'}"><strong>${GOAL_METRICS[k].fmt(v)}</strong> <small>${pct}%</small></span>`;
        }).join('');
        const w = Math.round(share(of(a), main) * 1000) / 10;
        return `<li${of(a) > 0 ? '' : ' class="zero"'}><a href="https://www.strava.com/activities/${encodeURIComponent(a.i)}" target="_blank" rel="noopener">
            <span class="goal-act-day">${day}</span>
            <span class="goal-act-name">${icon ? icon + ' ' : ''}${goalEsc(a.n || typeLabel(a.t))}</span>
            <span class="goal-contrib-vals">${vals}</span>
            <span class="goal-contrib-bar"><span style="width:${w}%"></span></span></a></li>`;
    }).join('');
    const label = keys.length > 1 ? ` · by ${GOAL_METRICS[main].label.toLowerCase()}` : '';
    const open = goalState.openCards.has(sport.key) ? ' open' : '';
    return `<details class="goal-contrib" data-goal-card="${sport.key}"${open}>
        <summary>${count}${label}</summary>
        <ul>${items}</ul>
    </details>`;
}

function goalWeekView(weeks, targetsFor) {
    const thisWeek = goalThisWeek();
    const wk = goalState.week || thisWeek;
    const isNow = wk === thisWeek;
    const result = goalWeekResult(weeks.get(wk), targetsFor(wk));
    const totals = weeks.get(wk) || {};

    let daysLeft = '';
    if (isNow) {
        const today = goalParseDate(goalIsoDate(new Date()));
        const left = 7 - ((today.getDay() + 6) % 7);   // today counts
        daysLeft = left === 1 ? 'Last day' : `${left} days left`;
    }

    const head = `<div class="goal-week-nav">
        <button type="button" class="goal-nav-btn" data-goal-week="${goalAddDays(wk, -7)}" aria-label="Previous week">‹</button>
        <div class="goal-week-title">
            <strong>${isNow ? 'This week' : goalWeekLabel(wk)}</strong>
            <small>${isNow ? `${goalWeekLabel(wk)} · ${daysLeft}` : (result.hit ? 'All goals hit' : goalMissText(result))}</small>
        </div>
        <button type="button" class="goal-nav-btn" data-goal-week="${goalAddDays(wk, 7)}" aria-label="Next week"${isNow ? ' disabled' : ''}>›</button>
    </div>`;

    const cards = GOAL_SPORTS.map(s => {
        const r = result.sports[s.key];
        if (!r) return '';
        const rows = r.rows.map(row => {
            const m = GOAL_METRICS[row.key];
            const left = row.target - row.done;
            const note = left <= 0 ? '<span class="goal-row-done">Done ✓</span>' : `${m.fmt(left)} to go`;
            return `<div class="goal-row">
                <div class="goal-row-top"><span>${m.label}</span><span class="goal-row-val"><strong>${m.fmt(row.done)}</strong> / ${m.fmt(row.target)}</span></div>
                ${goalBar(row.pct, row.done >= row.target)}
                <div class="goal-row-note">${note}</div>
            </div>`;
        }).join('');
        return `<section class="goal-card${r.hit ? ' hit' : ''}">
            <header class="goal-card-head">
                <span class="goal-card-icon">${s.icon}</span>
                <h2>${s.label}${s.note ? `<small class="goal-card-note">${s.note}</small>` : ''}</h2>
                <span class="goal-card-meta">${r.hit ? '<span class="goal-badge">Hit</span>' : `<span class="goal-pct${r.pct >= GOAL_NEAR_MISS ? ' near' : ''}">${Math.floor(r.pct * 100)}%</span>`}</span>
            </header>
            ${rows}
            ${goalContrib(s, r.rows, totals[s.key], wk)}
        </section>`;
    }).join('');

    const acts = [...new Set(GOAL_SPORTS.flatMap(s => totals[s.key]?.acts || []))]
        .sort((a, b) => (a.d === b.d ? (a.s || 0) - (b.s || 0) : a.d < b.d ? -1 : 1));
    const list = acts.length
        ? `<details class="goal-acts"><summary>Activities counted (${acts.length})</summary><ul>${acts.map(goalActRow).join('')}</ul></details>`
        : '';

    // Which targets this week is held to, once they have changed over time,
    // and a change waiting to start.
    const notes = [];
    const hist = goalState.history;
    if (hist.length > 1) {
        let since = '';
        for (const h of hist) if (h.from <= wk) since = h.from;
        notes.push(since ? `Targets set from the week of ${goalShortDate(since)}.`
            : `Targets from before ${goalShortDate(hist[1].from)}.`);
    }
    const next = hist.find(h => h.from > wk);
    if (isNow && next) notes.push(`New targets start ${goalShortDate(next.from)}: ${goalSummary(next.goals)}`);
    const noteHtml = notes.length ? `<p class="goal-note goal-week-targets">${notes.join(' ')}</p>` : '';

    return head + cards + noteHtml + list;
}

function goalHistory(weeks, targetsFor, streaks) {
    const thisWeek = goalThisWeek();
    const shown = goalState.week || thisWeek;
    const cols = [];
    for (let i = GOAL_HISTORY_WEEKS - 1; i >= 0; i--) cols.push(goalAddDays(thisWeek, -7 * i));
    const results = cols.map(wk => goalWeekResult(weeks.get(wk), targetsFor(wk)));
    const sports = GOAL_SPORTS.filter(s => results.some(r => r.sports[s.key]));

    const cell = (wk, pct, hit, isNow) => {
        const near = !hit && pct >= GOAL_NEAR_MISS;
        const cls = hit ? ' hit' : near ? ' near' : '';
        // A near miss is a hollow green square (faint fill + ring), so it reads
        // as almost there without being mistaken for a solid hit.
        const shade = hit ? '' : near ? `rgba(${GOAL_GREEN.join(', ')}, 0.3)` : goalShade(pct);
        const label = hit ? 'hit' : `${Math.floor(pct * 100)}%${near ? ', near miss' : ''}`;
        return `<button type="button" class="goal-cell${cls}${isNow ? ' now' : ''}${wk === shown ? ' shown' : ''}" data-goal-week="${wk}"${shade ? ` style="background:${shade}"` : ''} aria-label="${goalWeekLabel(wk)}: ${label}"></button>`;
    };
    const rows = sports.map(s => `<div class="goal-hist-row"><span class="goal-hist-label" title="${s.label}">${s.icon}</span>
        ${cols.map((wk, i) => {
            const r = results[i].sports[s.key];
            return cell(wk, r ? r.pct : 0, r?.hit, wk === thisWeek);
        }).join('')}</div>`).join('');
    const all = `<div class="goal-hist-row goal-hist-all"><span class="goal-hist-label">All</span>
        ${cols.map((wk, i) => cell(wk, results[i].pct, results[i].hit, wk === thisWeek)).join('')}</div>`;
    const first = goalParseDate(cols[0]).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

    return `<section class="goal-card goal-history">
        <header class="goal-card-head"><h2>Last ${GOAL_HISTORY_WEEKS} weeks</h2>
            <span class="goal-card-meta">${results.filter(r => r.hit).length} hit${results.some(r => r.near) ? ` · ${results.filter(r => r.near).length} near miss` : ''}</span></header>
        <div class="goal-streaks">
            <div><strong>${streaks.current}</strong><span>week streak${streaks.current >= 2 ? ' 🔥' : ''}</span></div>
            <div><strong>${streaks.best}</strong><span>best streak</span></div>
        </div>
        <div class="goal-hist">${rows}${all}
            <div class="goal-hist-axis"><span>${first}</span><span>This week</span></div>
        </div>
        <p class="goal-note">Each square is a week: solid green when every goal was hit; otherwise amber shading into green the closer it got, and a near miss (${Math.round(GOAL_NEAR_MISS * 100)}%+) is a green outline. Tap one to see that week.</p>
    </section>`;
}

// One block per goal: icon + name (+ what counts), then a labelled box for
// each of its metrics, side by side.
// The weeks a change can start from: next week, this week, the last
// GOAL_HISTORY_WEEKS weeks, or every week ('', replaces the whole history).
function goalStartOptions() {
    const thisWeek = goalThisWeek();
    const opts = [
        { value: goalAddDays(thisWeek, 7), label: `Next week (${goalShortDate(goalAddDays(thisWeek, 7))})` },
        { value: thisWeek, label: `This week (${goalShortDate(thisWeek)})` },
    ];
    for (let i = 1; i < GOAL_HISTORY_WEEKS; i++) {
        const wk = goalAddDays(thisWeek, -7 * i);
        opts.push({ value: wk, label: i === 1 ? `Last week (${goalShortDate(wk)})` : `Week of ${goalShortDate(wk)}` });
    }
    opts.push({ value: '', label: 'Every week (rewrite all history)' });
    return opts;
}

// The saved changes, newest first, under the editor.
function goalChangesList() {
    const hist = goalState.history;
    if (hist.length < 2) return '';
    const thisWeek = goalThisWeek();
    const rows = hist.map((h, i) => {
        const when = h.from ? (h.from > thisWeek ? `From ${goalShortDate(h.from)} (upcoming)` : `From ${goalShortDate(h.from)}`)
            : `Before ${goalShortDate(hist[1].from)}`;
        return `<li><span class="goal-change-when">${when}</span><span class="goal-change-what">${goalSummary(h.goals)}</span></li>`;
    }).reverse().join('');
    return `<div class="goal-changes"><h3>Target changes</h3><ul>${rows}</ul></div>`;
}

function goalEditor(targets) {
    const field = (s, k) => {
        const v = targets?.[s.key]?.[k];
        const m = GOAL_METRICS[k];
        return `<label class="goal-field">
            <span class="goal-field-label">${m.label}</span>
            <span class="goal-field-box"><input type="number" inputmode="decimal" min="0" step="any"
                name="${s.key}.${k}" value="${v > 0 ? v : ''}" placeholder="—"><span class="goal-field-unit">${m.unit}</span></span>
        </label>`;
    };
    const blocks = GOAL_SPORTS.map(s => `<fieldset class="goal-edit-block">
        <legend class="goal-edit-title"><span class="goal-card-icon">${s.icon}</span>
            <span><strong>${s.label}</strong>${s.note ? `<small>${s.note}</small>` : ''}</span></legend>
        <div class="goal-edit-fields" style="--n:${s.metrics.length}">${s.metrics.map(k => field(s, k)).join('')}</div>
    </fieldset>`).join('');
    return `<form class="goal-card goal-editor" id="goal-editor">
        <header class="goal-editor-head">
            <h2>Weekly targets</h2>
            <p>Leave a box empty for no target. A week counts as hit when every target is met.</p>
        </header>
        ${goalHasHistory(goalState.history) ? `<label class="goal-start">
            <span class="goal-field-label">New targets start</span>
            <select name="from">${goalStartOptions().map(o => `<option value="${o.value}"${o.value === goalThisWeek() ? ' selected' : ''}>${goalEsc(o.label)}</option>`).join('')}</select>
            <small>Weeks before it keep the targets they had.</small>
        </label>` : ''}
        ${blocks}
        <button type="button" class="goal-btn ghost goal-suggest" data-goal-action="suggest">↺ Fill from my last ${GOAL_BASE_WEEKS} weeks</button>
        <div class="goal-edit-actions">
            <button type="button" class="goal-btn ghost" data-goal-action="cancel">Cancel</button>
            <button type="submit" class="goal-btn">Save targets</button>
        </div>
        ${goalChangesList()}
    </form>`;
}

function renderGoals() {
    renderGoalsHomeCard();
    const root = document.getElementById('goals-root');
    if (!root) return;
    const acts = goalActivities();
    if (!acts.length || !goalState.loaded) {
        root.innerHTML = '<p class="goal-loading">Loading activities…</p>';
        return;
    }
    const weeks = goalWeeklyTotals();
    const targetsFor = goalTargetsResolver(weeks);

    if (goalState.editing) {
        // Start from the newest targets, an upcoming change included.
        const hist = goalState.history;
        root.innerHTML = goalEditor(goalHasHistory(hist) ? hist[hist.length - 1].goals : targetsFor(goalThisWeek()));
        return;
    }
    if (!goalHasTargets(targetsFor(goalThisWeek())) && !goalHasHistory(goalState.history)) {
        root.innerHTML = `<section class="goal-card goal-empty"><p>No weekly targets yet.</p>
            <button type="button" class="goal-btn" data-goal-action="edit">Set goals</button></section>`;
        return;
    }

    const banner = !goalHasHistory(goalState.history)
        ? `<div class="goal-banner">These targets are suggested from your last ${GOAL_BASE_WEEKS} weeks. <button type="button" class="goal-link" data-goal-action="edit">Edit</button> or <button type="button" class="goal-link" data-goal-action="keep">keep them</button>.</div>`
        : goalState.message ? `<div class="goal-banner">${goalEsc(goalState.message)}</div>` : '';

    root.innerHTML = banner
        + goalWeekView(weeks, targetsFor)
        + goalHistory(weeks, targetsFor, goalStreaks(weeks, targetsFor))
        + `<div class="goal-footer"><button type="button" class="goal-btn ghost" data-goal-action="edit"${goalState.saving ? ' disabled' : ''}>${goalState.saving ? 'Saving…' : 'Edit goals'}</button></div>`;
}

// Home: one wide card under Dashboard / Activity Map with a mini bar per sport.
function renderGoalsHomeCard() {
    const el = document.getElementById('home-goals');
    if (!el) return;
    const acts = goalActivities();
    if (!acts.length || !goalState.loaded) return;
    const weeks = goalWeeklyTotals();
    const result = goalWeekResult(weeks.get(goalThisWeek()), goalTargetsResolver(weeks)(goalThisWeek()));
    const sports = GOAL_SPORTS.filter(s => result.sports[s.key]);
    const meta = document.getElementById('home-goals-meta');
    const bars = document.getElementById('home-goals-bars');
    if (!sports.length) {
        if (meta) meta.textContent = 'Set your targets';
        if (bars) bars.innerHTML = '';
        return;
    }
    if (meta) meta.textContent = result.hit ? 'All goals hit ✓' : `${result.met} of ${result.total} goals hit`;
    if (bars) {
        bars.innerHTML = sports.map(s => {
            const r = result.sports[s.key];
            return `<span class="home-goal"><span class="home-goal-icon">${s.icon}</span>${goalBar(r.pct, r.hit)}</span>`;
        }).join('');
    }
}

// ── Events ───────────────────────────────────────────────────────────────────

function goalReadEditor(form) {
    const out = {};
    for (const s of GOAL_SPORTS) {
        const g = {};
        for (const k of s.metrics) {
            const v = Number(form.elements[`${s.key}.${k}`]?.value);
            if (v > 0) g[k] = Math.round(v * 10) / 10;
        }
        out[s.key] = g;
    }
    return out;
}

document.addEventListener('click', e => {
    const wkBtn = e.target.closest('[data-goal-week]');
    if (wkBtn && wkBtn.closest('#goals-root')) {
        const wk = wkBtn.dataset.goalWeek;
        goalState.week = wk >= goalThisWeek() ? null : wk;
        goalState.message = '';
        renderGoals();
        return;
    }
    const act = e.target.closest('[data-goal-action]');
    if (!act || !act.closest('#goals-root')) return;
    const action = act.dataset.goalAction;
    if (action === 'edit') { goalState.editing = true; renderGoals(); window.scrollTo(0, 0); }
    else if (action === 'cancel') { goalState.editing = false; renderGoals(); }
    else if (action === 'keep') saveGoals(goalSuggest(goalWeeklyTotals()), '');
    else if (action === 'suggest') {
        const form = document.getElementById('goal-editor');
        const s = goalSuggest(goalWeeklyTotals());
        for (const sp of GOAL_SPORTS) {
            for (const k of sp.metrics) {
                const input = form?.elements[`${sp.key}.${k}`];
                if (input) input.value = s[sp.key]?.[k] > 0 ? s[sp.key][k] : '';
            }
        }
    }
});

document.addEventListener('submit', e => {
    if (e.target.id !== 'goal-editor') return;
    e.preventDefault();
    const targets = goalReadEditor(e.target);
    const from = e.target.elements.from ? e.target.elements.from.value : '';
    goalState.editing = false;
    saveGoals(targets, from);
});

// Remember which cards' breakdowns are open ('toggle' doesn't bubble).
document.addEventListener('toggle', e => {
    const d = e.target;
    if (!d.matches?.('.goal-contrib')) return;
    if (d.open) goalState.openCards.add(d.dataset.goalCard);
    else goalState.openCards.delete(d.dataset.goalCard);
}, true);

// Re-render on every load and after a sync (strava.js fires 'stravaload').
document.addEventListener('stravaload', e => {
    if (e.detail?.state === 'loaded') renderGoals();
});

document.addEventListener('DOMContentLoaded', () => {
    if (!document.getElementById('goals-root')) return;
    loadGoals();
});

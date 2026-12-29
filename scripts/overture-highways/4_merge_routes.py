#!/usr/bin/env python3
"""Step 4: merge the route pieces into data/highways.json + data/interstateHighways.json.

    python3 4_merge_routes.py <repo> [--write]

Each piece is split at state lines (data/admin1/us.geojson). An existing
segment of the same highway that is a sparse sketch of it is redrawn on the
road (its names, miles and drivenBy kept); a detailed one that follows another
road is left alone and that stretch is not added again. Whatever no existing
segment of the highway covers (within 400 m) becomes new segments, cut at
towns (every 6+ miles; villages after 25) and at junctions past 70 miles,
named by town, junction, state line or the neighbouring segment's town. A
new segment is driven by whoever drove an existing line along 90% of it.
Lines keep ~25 m of detail. Writes report.json (rebuilt / mismatch / added).
"""
import json, math, pickle, re, sys, collections
from shapely.geometry import LineString, Point, shape, MultiLineString
from shapely.ops import substring, transform as shp_transform
from shapely.strtree import STRtree
from shapely.prepared import prep
from pyproj import Transformer

REPO = sys.argv[1]
WRITE = '--write' in sys.argv
WEST = 'WA OR CA NV ID MT WY UT AZ NM'.split()
SCOPE = set(WEST) | {'CO'}          # US + Interstate gaps are filled here
STATE_NAMES = {}
T = Transformer.from_crs(4326, 5070, always_xy=True)
Ti = Transformer.from_crs(5070, 4326, always_xy=True)
MI = 1609.344
report = collections.defaultdict(list)

def to_xy(latlngs):
    lat, lng = zip(*latlngs)
    xs, ys = T.transform(lng, lat)
    return list(zip(xs, ys))

def to_ll(xys):
    xs, ys = zip(*xys)
    lng, lat = Ti.transform(xs, ys)
    return [[round(a, 4), round(b, 4)] for a, b in zip(lat, lng)]

# ---------- states ----------
us = json.load(open(f'{REPO}/data/admin1/us.geojson'))
st_geoms, st_codes = [], []
for f in us['features']:
    code = f['properties']['id'][3:]
    STATE_NAMES[code] = f['properties']['name']
    g = shp_transform(lambda x, y, z=None: T.transform(x, y), shape(f['geometry']))
    st_geoms.append(g); st_codes.append(code)
st_tree = STRtree(st_geoms)
st_prep = [prep(g) for g in st_geoms]

def state_at(p):
    pt = Point(p)
    for i in st_tree.query(pt):
        if st_prep[i].contains(pt):
            return st_codes[i]
    i = st_tree.query_nearest(pt, max_distance=8000)
    return st_codes[i[0]] if len(i) else None

# ---------- places ----------
places = json.load(open('places.json'))
pl_pts, pl_meta = [], []
for p in places:
    if not p['name'] or not p['region'] or not p['region'].startswith('US-'):
        continue
    p['name'] = p['name'].split(';')[0].strip()
    x, y = T.transform(p['lng'], p['lat'])
    pl_pts.append(Point(x, y)); pl_meta.append(p)
pl_tree = STRtree(pl_pts)
RANK = {'city': 0, 'town': 1, 'village': 2, 'hamlet': 3, None: 3}

def places_near(geom, dist, classes):
    out = []
    for i in pl_tree.query(geom.buffer(dist)):
        m = pl_meta[i]
        if m['cls'] in classes and pl_pts[i].distance(geom) <= dist:
            out.append(i)
    return out

# ---------- existing data ----------
files = {'interstates': json.load(open(f'{REPO}/data/interstateHighways.json')),
         'highways': json.load(open(f'{REPO}/data/highways.json'))}
entries = []  # (file, entry)
for fk, data in files.items():
    for e in data[fk]:
        entries.append((fk, e))
persons = sorted({p for _, e in entries for s in e['routeSegments'] for p in s.get('drivenBy') or []})

def seg_line(s):
    pts = s['waypoints'] if s.get('waypoints') and len(s['waypoints']) >= 2 else [s['from'], s['to']]
    return LineString(to_xy(pts))

def num_parse(number):
    """'US-2-WA' -> ('US', '2'); 'I-84W' -> ('I', '84'); 'CO-141' -> ('CO', '141')."""
    m = re.match(r'^(I|US|[A-Z]{2})-(\d+[A-Z]?)', number)
    if not m:
        return None
    kind, n = m.groups()
    if kind == 'I':
        n = re.match(r'\d+', n).group()
    return kind, n

def key_label(key):
    net, ref = key
    if net == 'US:I': return f'I-{ref}'
    if net == 'US:US': return f'US-{ref}'
    return f'{net[3:]}-{ref}'

# ---------- route pieces ----------
pieces = pickle.load(open('pieces.pkl', 'rb'))
WANT = lambda k: k[0] in ('US:I', 'US:US') or k[0][3:] in WEST
# OSM tags a few unsigned desert roads near the Tooele Army Depot as UT-900 / UT-901.
SKIP = {('US:UT', '900'), ('US:UT', '901')}
pieces = {k: [LineString(p) for p in v] for k, v in pieces.items() if WANT(k) and k not in SKIP}
# Ends with no named place within 40 km.
END_FIX = {('UT-211', 'End'): 'Needles Visitor Center'}

# All route lines, for junction names.
jx_lines, jx_label = [], []
for k, v in pieces.items():
    for l in v:
        jx_lines.append(l); jx_label.append(key_label(k))
for fk, e in entries:  # Colorado routes we don't rebuild
    pn = num_parse(e['number'])
    if pn and pn[0] == 'CO':
        for s in e['routeSegments']:
            jx_lines.append(seg_line(s)); jx_label.append(f'CO-{pn[1]}')
jx_tree = STRtree(jx_lines)

def jx_rank(label):
    kind, n = label.split('-', 1)
    return ({'I': 0, 'US': 1}.get(kind, 2), int(re.match(r'\d+', n).group()))

def junction_at(pt, own, dist=400):
    best = None
    for i in jx_tree.query(pt.buffer(dist)):
        lab = jx_label[i]
        if lab == own or jx_lines[i].distance(pt) > dist:
            continue
        if best is None or jx_rank(lab) < jx_rank(best):
            best = lab
    return best

# ---------- map keys to entries ----------
def candidates(key):
    net, ref = key
    lab = key_label(key)
    out = []
    for idx, (fk, e) in enumerate(entries):
        pn = num_parse(e['number'])
        if not pn:
            continue
        kind, n = pn
        if net == 'US:I' and kind == 'I' and n == ref and fk == 'interstates':
            out.append(idx)
        elif net == 'US:US' and kind == 'US' and n == ref and re.match(rf'^US-{ref}(-[A-Z]{{2}})?$', e['number']):
            out.append(idx)
        elif net[3:] in WEST and e['number'] == lab:
            out.append(idx)
    return out

def mentions(key):
    """Entries that cover this route under another number, e.g. 'Utah Route 56 / NV-319'."""
    lab = key_label(key)
    return [i for i, (fk, e) in enumerate(entries)
            if re.search(rf'(^|[^\w-]){re.escape(lab)}($|[^\w])', (e.get('name') or '') + ' | ' + (e.get('description') or ''))
            and e['number'] != lab]

# ---------- state clipping ----------
def clip_states(line):
    """Split a line into (state, LineString, start_is_line, end_is_line, prev_state, next_state)."""
    coords = list(line.coords)
    # densify so short state crossings are seen
    dense = [coords[0]]
    for a, b in zip(coords, coords[1:]):
        L = math.dist(a, b); n = int(L // 500)
        for i in range(1, n + 1):
            t = i / (n + 1); dense.append((a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t))
        dense.append(b)
    sts = [state_at(p) for p in dense]
    # smooth flickers along borders: a run under 1 km takes its neighbours' state
    runs = []
    for p, s in zip(dense, sts):
        if runs and runs[-1][0] == s:
            runs[-1][1].append(p)
        else:
            runs.append([s, [p]])
    changed = True
    while changed and len(runs) > 1:
        changed = False
        for i, r in enumerate(runs):
            L = sum(math.dist(r[1][j], r[1][j + 1]) for j in range(len(r[1]) - 1))
            if L < 1000 and len(runs) > 1:
                tgt = i - 1 if i > 0 else i + 1
                if 0 < i < len(runs) - 1 and runs[i - 1][0] != runs[i + 1][0] and r[0] is not None:
                    continue
                if tgt < i:
                    runs[tgt][1].extend(r[1])
                else:
                    runs[tgt][1][:0] = r[1]
                runs.pop(i); changed = True
                # merge equal neighbours
                k = 0
                while k < len(runs) - 1:
                    if runs[k][0] == runs[k + 1][0]:
                        runs[k][1].extend(runs[k + 1][1]); runs.pop(k + 1)
                    else:
                        k += 1
                break
    out = []
    for i, (s, pts) in enumerate(runs):
        # share the boundary vertex with the next run
        if i + 1 < len(runs):
            pts = pts + [runs[i + 1][1][0]]
        if len(pts) < 2:
            continue
        prev_s = runs[i - 1][0] if i > 0 else None
        next_s = runs[i + 1][0] if i + 1 < len(runs) else None
        out.append((s, LineString(pts), prev_s, next_s))
    return out

# ---------- rebuild sketched existing segments ----------
def densify_pts(line, step=300):
    n = max(1, int(line.length // step))
    return [line.interpolate(i * line.length / n) for i in range(n + 1)]

def in_west(line):
    return all(state_at(p) in WEST for p in [line.coords[0], line.coords[-1], line.interpolate(0.5, normalized=True).coords[0]])

def simplify_ll(line, tol=25):
    s = line.simplify(tol, preserve_topology=False)
    return to_ll(list(s.coords))

key_entries = {k: candidates(k) for k in pieces}
masks = collections.defaultdict(list)
rebuilt = 0
for key, idxs in key_entries.items():
    for idx in idxs:
        fk, e = entries[idx]
        for s in e['routeSegments']:
            old = seg_line(s)
            if old.length < 100 or not in_west(old):
                continue
            a, b = Point(old.coords[0]), Point(old.coords[-1])
            best = None
            for pl in pieces[key]:
                da, db = pl.distance(a), pl.distance(b)
                if da < 3000 and db < 3000 and (best is None or da + db < best[0]):
                    best = (da + db, pl)
            if not best:
                continue
            pl = best[1]
            ta, tb = pl.project(a), pl.project(b)
            if abs(tb - ta) < 500:
                continue
            sub = substring(pl, ta, tb)
            dev_new = max(old.distance(p) for p in densify_pts(sub))
            if dev_new <= 600:
                continue
            dev_old = max(sub.distance(p) for p in densify_pts(old))
            ratio = sub.length / max(old.length, 1)
            density = len(s.get('waypoints') or []) / max(old.length / 1000, 0.1)   # points per km
            if 0.6 <= ratio <= 2.5 and (dev_old <= 3000 or density < 0.3):
                report['rebuilt'].append(f"{e['number']}: {s['description']} (was {dev_new/1000:.1f} km off, {len(s['waypoints'])} pts)")
                if True:
                    s['waypoints'] = simplify_ll(sub)
                    s['from'] = s['waypoints'][0]; s['to'] = s['waypoints'][-1]
                    if not s.get('miles'):
                        s['miles'] = round(sub.length / MI)
                rebuilt += 1
            else:
                masks[key].append(sub)
                report['mismatch'].append(f"{e['number']}: {s['description']} (OSM line {dev_new/1000:.1f} km away, old {dev_old/1000:.1f} km, ratio {ratio:.2f})")

# ---------- existing coverage ----------
cov_lines, cov_entry, cov_driven = [], [], []
for idx, (fk, e) in enumerate(entries):
    for s in e['routeSegments']:
        l = seg_line(s)
        cov_lines.append(l); cov_entry.append(idx); cov_driven.append(set(s.get('drivenBy') or []))
cov_tree = STRtree(cov_lines)

def covered_by(pt, idxset, dist):
    for i in cov_tree.query(pt.buffer(dist)):
        if cov_entry[i] in idxset and cov_lines[i].distance(pt) <= dist:
            return True
    return False

def driven_by(line):
    pts = densify_pts(line, 200)
    out = []
    for p in persons:
        hit = 0
        for pt in pts:
            for i in cov_tree.query(pt.buffer(150)):
                if p in cov_driven[i] and cov_lines[i].distance(pt) <= 150:
                    hit += 1; break
        if hit / len(pts) >= 0.9:
            out.append(p)
    return out

# ---------- naming ----------
def town_at(pt, dist=2500):
    best = None
    for i in places_near(pt, dist, ('city', 'town', 'village')):
        m = pl_meta[i]; d = pl_pts[i].distance(pt)
        score = (RANK[m['cls']], d)
        if best is None or score < best[0]:
            best = (score, m['name'])
    return best and best[1]

def nearest_place(pt):
    for dist, cls in ((1500, ('city', 'town', 'village', 'hamlet')), (40000, ('city', 'town', 'village', 'hamlet', None))):
        c = places_near(pt, dist, cls)
        if c:
            i = min(c, key=lambda i: (pl_pts[i].distance(pt) > 1500, RANK[pl_meta[i]['cls']] if dist > 1500 else 0, pl_pts[i].distance(pt)))
            m = pl_meta[i]
            return m['name'] if pl_pts[i].distance(pt) <= 1500 else f"near {m['name']}"
    return None

seam_pts = []
def seam_name(pt, idxset):
    best = None
    for idx in idxset:
        for s in entries[idx][1]['routeSegments']:
            for k, nk in (('from', 'fromCity'), ('to', 'toCity')):
                if not s.get(nk) or 'State Line' in s[nk]:
                    continue
                q = Point(T.transform(s[k][1], s[k][0]))
                dd = q.distance(pt)
                if dd < 3000 and (best is None or dd < best[0]):
                    best = (dd, s[nk])
    return best and best[1]

def end_name(pt, own, stateline=None, idxset=()):
    if stateline:
        return f'{STATE_NAMES[stateline]} State Line'
    sn = seam_name(pt, idxset)
    if sn:
        return sn
    t = town_at(pt, 2000)
    if t:
        return t
    j = junction_at(pt, own, 400)
    if j:
        return f'{j} Junction'
    c = places_near(pt, 1500, ('city', 'town', 'village', 'hamlet'))
    if c:
        return pl_meta[min(c, key=lambda i: pl_pts[i].distance(pt))]['name']
    j = junction_at(pt, own, 1500)
    if j:
        return f'{j} Junction'
    return nearest_place(pt) or 'End'

# ---------- split a new run ----------
MIN_SEG, VILLAGE_AFTER, MAX_SEG = 6 * MI, 25 * MI, 70 * MI

def split_run(line, own):
    L = line.length
    cands = []
    for i in places_near(line, 1500, ('city', 'town', 'village')):
        m = pl_meta[i]
        cands.append((line.project(pl_pts[i]), RANK[m['cls']], m['name']))
    cands.sort()
    cuts = [(0.0, None)]
    for pos, rank, name in cands:
        gap = pos - cuts[-1][0]
        if gap < MIN_SEG or L - pos < 4 * MI:
            continue
        if rank == 2 and gap < VILLAGE_AFTER:
            continue
        if cuts[-1][1] == name:
            continue
        cuts.append((pos, name))
    cuts.append((L, None))
    # break long stretches at junctions
    out = []
    for (a, na), (b, nb) in zip(cuts, cuts[1:]):
        stack = [(a, na, b, nb)]
        while stack:
            a1, n1, b1, n2 = stack.pop()
            if b1 - a1 > MAX_SEG:
                mid = (a1 + b1) / 2; best = None
                sub = substring(line, a1 + 10 * MI, b1 - 10 * MI)
                for i in jx_tree.query(sub.buffer(200)):
                    lab = jx_label[i]
                    if lab == own:
                        continue
                    x = jx_lines[i].intersection(sub)
                    if x.is_empty:
                        continue
                    for g in getattr(x, 'geoms', [x]):
                        p = g.centroid if g.geom_type != 'Point' else g
                        pos = line.project(p)
                        sc = abs(pos - mid)
                        if best is None or sc < best[0]:
                            best = (sc, pos, f'{lab} Junction')
                if best:
                    stack.append((best[1], best[2], b1, n2)); stack.append((a1, n1, best[1], best[2]))
                    continue
            out.append((a1, n1, b1, n2))
    out.sort()
    return out

# ---------- build new segments ----------
new_entries = {}  # number -> entry (new)
added = collections.Counter(); added_mi = collections.Counter()

def entry_for(key, st, line):
    """Pick (fk, entry) to receive a piece of `key` in state `st`."""
    net, ref = key
    lab = key_label(key)
    fk = 'interstates' if net == 'US:I' else 'highways'
    cands = [entries[i] for i in key_entries[key]]
    if net == 'US:I':
        if len(ref) == 3:
            # auxiliary interstates repeat across states: match by distance
            cands = cands + [v for n, v in new_entries.items() if n.startswith(lab + ' ')]
            near = [(fk2, e) for fk2, e in cands
                    if e['routeSegments'] and min(seg_line(s).distance(line) for s in e['routeSegments']) < 60000]
            if near:
                return near[0]
            number = f'{lab} {st}'
        else:
            if cands:
                return cands[0]
            number = lab
    elif net == 'US:US':
        if len(cands) == 1:
            return cands[0]
        if cands:
            same = [c for c in cands if c[1]['number'].endswith('-' + st)]
            if same:
                return same[0]
            return min(cands, key=lambda c: min(seg_line(s).distance(line) for s in c[1]['routeSegments']))
        number = lab
    else:
        if cands:
            return cands[0]
        number = lab
    if number not in new_entries:
        if net == 'US:I':
            name = f'Interstate {ref}'
        elif net == 'US:US':
            name = f'US Route {ref}'
        else:
            name = f'{STATE_NAMES[net[3:]]} Route {ref}'
        e = {'number': number, 'name': name, 'description': '', 'states': [], 'length': 0, 'routeSegments': []}
        new_entries[number] = (fk, e)
        files[fk][fk].append(e)
        entries.append((fk, e))
    return new_entries[number]

touched = set()
for key in sorted(pieces, key=lambda k: (k[0] != 'US:I', k[0] != 'US:US', k[0], int(re.match(r'\d+', k[1]).group()), k[1])):
    net, ref = key
    lab = key_label(key)
    cover_idx = set(key_entries[key]) | set(mentions(key))
    for pl in pieces[key]:
        # orient: dominant axis west->east or south->north
        x0, y0 = pl.coords[0]; x1, y1 = pl.coords[-1]
        if (abs(x1 - x0) >= abs(y1 - y0) and x1 < x0) or (abs(y1 - y0) > abs(x1 - x0) and y1 < y0):
            pl = LineString(pl.coords[::-1])
        for st, part, prev_s, next_s in clip_states(pl):
            if st not in SCOPE:
                continue
            if net[3:] in WEST and st != net[3:]:
                continue
            if st == 'CO' and net not in ('US:I', 'US:US'):
                continue
            # coverage along the part
            n = max(2, int(part.length // 150))
            pos = [i * part.length / n for i in range(n + 1)]
            mk = [m for m in masks[key] if m.distance(part) < 100]
            cov = [covered_by(part.interpolate(p), cover_idx, 400) or any(m.distance(part.interpolate(p)) < 60 for m in mk) for p in pos]
            # runs of uncovered
            runs = []; i = 0
            while i < len(cov):
                if cov[i]:
                    i += 1; continue
                j = i
                while j + 1 < len(cov) and not cov[j + 1]:
                    j += 1
                runs.append([pos[max(i - 1, 0)], pos[min(j + 1, len(pos) - 1)]])
                i = j + 1
            # merge runs separated by < 1.5 km of coverage (crossings)
            merged = []
            for r in runs:
                if merged and r[0] - merged[-1][1] < 1500:
                    merged[-1][1] = r[1]
                else:
                    merged.append(r)
            for a, b in merged:
                if b - a < 1.5 * MI:
                    continue
                run = substring(part, a, b)
                fk, e = entry_for(key, st, run)
                at_start_line = a == 0 and prev_s is not None and prev_s != st
                at_end_line = abs(b - part.length) < 1 and next_s is not None and next_s != st
                cuts = split_run(run, e['number'] if net[3:] in WEST else lab)
                for (s0, n0, s1, n1) in cuts:
                    sl = substring(run, s0, s1)
                    if sl.length < 300:
                        continue
                    p0, p1 = Point(sl.coords[0]), Point(sl.coords[-1])
                    fn = n0 or end_name(p0, lab, prev_s if (s0 == 0 and at_start_line) else None, cover_idx)
                    tn = n1 or end_name(p1, lab, next_s if (abs(s1 - run.length) < 1 and at_end_line) else None, cover_idx)
                    fn = END_FIX.get((e['number'], fn), fn); tn = END_FIX.get((e['number'], tn), tn)
                    desc = f'{fn} to {tn}'
                    if fn == tn:
                        if 'Junction' in fn or 'State Line' in fn:
                            mid = sl.interpolate(0.5, normalized=True)
                            c = places_near(mid, 15000, ('city', 'town', 'village', 'hamlet'))
                            if c:
                                desc = f"{fn} to {tn} via {pl_meta[min(c, key=lambda i: pl_pts[i].distance(mid))]['name']}"
                        else:
                            desc = f"Through {fn.removeprefix('near ')}"
                    sts = [st]
                    if s0 == 0 and at_start_line: sts = [prev_s, st]
                    if abs(s1 - run.length) < 1 and at_end_line: sts = sts + [next_s]
                    wps = simplify_ll(sl)
                    seg = {'from': wps[0], 'to': wps[-1], 'description': desc,
                           'miles': max(1, round(sl.length / MI)), 'fromCity': fn, 'toCity': tn,
                           'states': sts, 'waypoints': wps, 'drivenBy': driven_by(sl)}
                    e['routeSegments'].append(seg)
                    for s in sts:
                        if s and s not in e['states'] and s in STATE_NAMES:
                            e['states'].append(s)
                    touched.add(id(e))
                    added[st] += 1; added_mi[st] += seg['miles']
                    report['added'].append(f"{e['number']}: {seg['description']} ({seg['miles']} mi){' driven ' + ','.join(seg['drivenBy']) if seg['drivenBy'] else ''}")

# entry totals + descriptions
for fk, e in entries:
    if id(e) not in touched:
        continue
    total = sum(s.get('miles') or 0 for s in e['routeSegments'])
    e['length'] = max(e.get('length') or 0, total)
    if not e['description']:
        # chain consecutive segments into "A to B; C to D"
        parts = []
        for s in e['routeSegments']:
            if parts and parts[-1][1] == s['fromCity']:
                parts[-1][1] = s['toCity']
            else:
                parts.append([s['fromCity'], s['toCity']])
        e['description'] = '; '.join(f'{a} to {b}' for a, b in parts[:3]) + ('; …' if len(parts) > 3 else '')

print('rebuilt', rebuilt)
print('added', sum(added.values()), dict(added))
print('miles', sum(added_mi.values()), dict(added_mi))
print('new entries', len(new_entries))
json.dump(report, open('report.json', 'w'), indent=1)
if WRITE:
    for fk, path in (('interstates', 'data/interstateHighways.json'), ('highways', 'data/highways.json')):
        with open(f'{REPO}/{path}', 'w') as f:
            json.dump(files[fk], f, ensure_ascii=False, separators=(',', ':'))
    print('written')

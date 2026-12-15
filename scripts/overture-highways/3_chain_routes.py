#!/usr/bin/env python3
"""Step 3: chain each route's segments into one line per piece.

Per (network, ref): a graph of the segments, the longest shortest path
through each connected part (so a divided highway gives one carriageway, and
trim_fold stops a path that turns round onto the other one), then what is
left over, if it isn't just the other carriageway.

Reads segs.pkl, writes pieces.pkl: {(network, ref): [ [(x, y), ...], ... ]}
in EPSG:5070 metres.
"""
import pickle, re, collections, heapq, math, sys
from shapely import wkb
from shapely.geometry import LineString, Point
from shapely.strtree import STRtree
from pyproj import Transformer

WEST = 'WA OR CA NV ID MT WY UT AZ NM'.split()
NETS = {'US:I', 'US:US'} | {'US:' + s for s in WEST}
REF_OK = re.compile(r'^\d+[ABCEINSW]?$')

T = Transformer.from_crs(4326, 5070, always_xy=True)

rows = pickle.load(open('segs.pkl', 'rb'))
groups = collections.defaultdict(dict)
for r in rows:
    for x in r['routes'] or []:
        net, ref = x['network'], x['ref']
        if net not in NETS or not ref or not REF_OK.match(str(ref).strip()):
            continue
        groups[(net, str(ref).strip())][r['id']] = r['geom']
print('keys', len(groups), file=sys.stderr)

geom_cache = {}
def line_xy(gid, g):
    if gid not in geom_cache:
        ls = wkb.loads(g)
        lon, lat = zip(*ls.coords)
        xs, ys = T.transform(lon, lat)
        geom_cache[gid] = list(zip(xs, ys))
    return geom_cache[gid]

def d(a, b):
    return math.hypot(a[0] - b[0], a[1] - b[1])

def trim_fold(coords, step=100, near=300, run_len=30):
    """Cut a path that turns round at a far end and comes back down the
    other carriageway: stop where it runs alongside its own earlier part."""
    line = LineString(coords); L = line.length
    if L < 3000:
        return coords
    pts = [line.interpolate(s).coords[0] for s in range(0, int(L), step)]
    grid = collections.defaultdict(list)
    run = 0; cut = None
    for i, p in enumerate(pts):
        gx, gy = int(p[0] // near), int(p[1] // near)
        hit = False
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for j in grid[(gx + dx, gy + dy)]:
                    if i - j > 2000 // step and d(pts[j], p) < near:
                        hit = True; break
                if hit: break
            if hit: break
        run = run + 1 if hit else 0
        if run >= run_len:
            cut = (i - run_len + 1) * step
            break
        grid[(gx, gy)].append(i)
    if cut is None:
        return coords
    from shapely.ops import substring
    return list(substring(line, 0, cut).coords)

def build_pieces(segs):
    lines = [line_xy(i, g) for i, g in segs.items()]
    lines = [l for l in lines if len(l) >= 2]
    # Split lines at interior vertices that are endpoints of other lines.
    ends = set()
    for l in lines:
        ends.add((round(l[0][0], 1), round(l[0][1], 1)))
        ends.add((round(l[-1][0], 1), round(l[-1][1], 1)))
    edges = []
    for l in lines:
        cur = [l[0]]
        for p in l[1:-1]:
            cur.append(p)
            if (round(p[0], 1), round(p[1], 1)) in ends:
                edges.append(cur); cur = [p]
        cur.append(l[-1])
        edges.append(cur)
    # Snap endpoints within 25 m into nodes.
    node_of = {}
    nodes = []
    grid = collections.defaultdict(list)
    def node(p):
        k = (round(p[0], 1), round(p[1], 1))
        if k in node_of:
            return node_of[k]
        gx, gy = int(p[0] // 50), int(p[1] // 50)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for n in grid[(gx + dx, gy + dy)]:
                    if d(nodes[n], p) < 25:
                        node_of[k] = n
                        return n
        n = len(nodes); nodes.append(p); grid[(gx, gy)].append(n); node_of[k] = n
        return n
    E = []
    adj = collections.defaultdict(list)
    for e in edges:
        a, b = node(e[0]), node(e[-1])
        if a == b and len(e) < 3:
            continue
        L = sum(d(e[i], e[i + 1]) for i in range(len(e) - 1))
        idx = len(E); E.append((a, b, e, L))
        adj[a].append((b, idx)); adj[b].append((a, idx))

    remaining = set(range(len(E)))
    accepted = []

    def dijkstra(src, allowed):
        dist = {src: 0.0}; prev = {}
        h = [(0.0, src)]
        while h:
            du, u = heapq.heappop(h)
            if du > dist[u]:
                continue
            for v, ei in adj[u]:
                if ei not in allowed:
                    continue
                nd = du + E[ei][3]
                if nd < dist.get(v, 1e18):
                    dist[v] = nd; prev[v] = (u, ei); heapq.heappush(h, (nd, v))
        return dist, prev

    while remaining:
        # One connected component of the remaining edges.
        start = E[next(iter(remaining))][0]
        comp = set(); stack = [start]; seen = {start}
        while stack:
            u = stack.pop()
            for v, ei in adj[u]:
                if ei in remaining and ei not in comp:
                    comp.add(ei)
                    if v not in seen:
                        seen.add(v); stack.append(v)
        total = sum(E[i][3] for i in comp)
        if total < 1500:
            remaining -= comp
            continue
        dist, _ = dijkstra(start, comp)
        a = max(dist, key=dist.get)
        dist, prev = dijkstra(a, comp)
        b = max(dist, key=dist.get)
        # Walk the path b -> a.
        path_edges = []
        u = b
        while u != a:
            pu, ei = prev[u]; path_edges.append((ei, pu, u)); u = pu
        path_edges.reverse()
        coords = []
        for ei, pu, u in path_edges:
            ea, eb, pts, _ = E[ei]
            seq = pts if ea == pu else pts[::-1]
            if coords:
                seq = seq[1:]
            coords.extend(seq)
        if len(coords) < 2:
            remaining -= comp
            continue
        coords = trim_fold(coords)
        line = LineString(coords)
        # Drop this component's edges that run alongside the path (other carriageway).
        buf = line.buffer(250)
        used = {ei for ei, _, _ in path_edges}
        for ei in comp:
            if ei in used or buf.contains(LineString(E[ei][2]) if len(E[ei][2]) > 1 else Point(E[ei][2][0])):
                remaining.discard(ei)
        remaining -= used
        if line.length < 1500:
            continue
        # A piece mostly within 2 km of an accepted one is a far-apart carriageway.
        if accepted:
            near = 0; n = 0
            for i in range(0, int(line.length), 300):
                p = line.interpolate(i); n += 1
                if any(o.distance(p) < 2000 for o in accepted):
                    near += 1
            if n and near / n > 0.75:
                continue
        accepted.append(line)
    return [list(l.coords) for l in accepted]

out = {}
for i, (k, segs) in enumerate(sorted(groups.items())):
    out[k] = build_pieces(segs)
    if i % 100 == 0:
        print(i, k, len(segs), len(out[k]), file=sys.stderr)
pickle.dump(out, open('pieces.pkl', 'wb'))
print('pieces', sum(len(v) for v in out.values()), file=sys.stderr)

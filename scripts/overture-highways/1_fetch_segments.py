#!/usr/bin/env python3
"""Step 1: download the road segments that carry a route number.

Overture Maps' transportation segments (OpenStreetMap roads, with each OSM
route relation's network + ref in `routes`) are read straight from its public
S3 bucket, only the row groups whose bbox stats touch W, only the rows whose
routes are in NETS. About 2 GB for the western states; writes segs.pkl.

Run every step from one empty scratch directory (not the repo):
    pip install pyarrow fsspec aiohttp shapely pyproj
    python3 <repo>/scripts/overture-highways/1_fetch_segments.py
    python3 <repo>/scripts/overture-highways/2_fetch_places.py
    python3 <repo>/scripts/overture-highways/3_chain_routes.py
    python3 <repo>/scripts/overture-highways/4_merge_routes.py <repo>           # dry run, report.json
    python3 <repo>/scripts/overture-highways/4_merge_routes.py <repo> --write
Overpass was unreachable when this was written (Dec 2026); Overture carries
the same route relations. Bump RELEASE to a newer release folder as needed.
"""
import re, urllib.request
import fsspec, pyarrow.parquet as pq, json, pickle, sys
from concurrent.futures import ThreadPoolExecutor
fs = fsspec.filesystem('https', client_kwargs={'trust_env': True})
base='https://overturemaps-us-west-2.s3.amazonaws.com/'
RELEASE = '2026-11-18.0'
prefix = f'release/{RELEASE}/theme=transportation/type=segment/'
listing = urllib.request.urlopen(f'{base}?list-type=2&prefix={prefix}').read().decode()
keys = re.findall(r'<Key>([^<]+)</Key>', listing)
assert keys and '<IsTruncated>true' not in listing, 'empty or truncated listing'
W=(-125.0,31.2,-101.9,49.2)
NETS={'US:I','US:US','US:WA','US:OR','US:CA','US:NV','US:ID','US:MT','US:MT:secondary','US:WY','US:UT','US:AZ','US:NM','US:CO'}
def rgs(k):
    f=pq.ParquetFile(fs.open(base+k))
    md=f.metadata; names=[md.row_group(0).column(i).path_in_schema for i in range(md.row_group(0).num_columns)]
    ix={n:i for i,n in enumerate(names)}
    out=[]
    for r in range(md.num_row_groups):
        rg=md.row_group(r); g=lambda n: rg.column(ix[n]).statistics
        if g('bbox.xmin').min > W[2] or g('bbox.xmax').max < W[0] or g('bbox.ymin').min > W[3] or g('bbox.ymax').max < W[1]: continue
        out.append((k,r))
    return out
todo=[]
with ThreadPoolExecutor(16) as ex:
    for o in ex.map(rgs,keys): todo+=o
print('row groups',len(todo),flush=True)
def get(kr):
    k,r=kr
    for attempt in range(4):
        try:
            f=pq.ParquetFile(fs.open(base+k, block_size=2**24))
            t=f.read_row_group(r, columns=['id','class','routes','bbox'])
            keep=[]
            for i,rt in enumerate(t.column('routes').to_pylist()):
                if rt and any((x.get('network') in NETS) for x in rt):
                    b=t.column('bbox')[i].as_py()
                    if b['xmax']<W[0] or b['xmin']>W[2] or b['ymax']<W[1] or b['ymin']>W[3]: continue
                    keep.append(i)
            if not keep: return []
            g=f.read_row_group(r, columns=['geometry','connectors','road_flags','sources']).take(keep)
            t=t.take(keep)
            return [dict(id=a,cls=b,routes=c,geom=d,conn=e,flags=fl,src=s) for a,b,c,d,e,fl,s in zip(t.column('id').to_pylist(),t.column('class').to_pylist(),t.column('routes').to_pylist(),g.column('geometry').to_pylist(),g.column('connectors').to_pylist(),g.column('road_flags').to_pylist(),g.column('sources').to_pylist())]
        except Exception as e:
            err=e
    print('FAIL',kr,err,flush=True); return []
rows=[]; n=0
with ThreadPoolExecutor(12) as ex:
    for o in ex.map(get,todo):
        rows+=o; n+=1
        if n%50==0: print(n,len(rows),flush=True)
pickle.dump(rows,open('segs.pkl','wb'))
print('done',len(rows))

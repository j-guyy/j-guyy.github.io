#!/usr/bin/env python3
"""Step 2: named localities (city / town / village / hamlet) in the west,
from Overture's divisions theme, to split and name segments. Writes places.json.
See 1_fetch_segments.py for the whole run."""
import fsspec, pyarrow.parquet as pq, json
fs = fsspec.filesystem('https', client_kwargs={'trust_env': True})
url='https://overturemaps-us-west-2.s3.amazonaws.com/release/2026-11-18.0/theme=divisions/type=division/part-00000-042a5a03-8f91-5458-896a-b4ace19097d9-c000.zstd.parquet'
f=pq.ParquetFile(fs.open(url, block_size=2**24))
md=f.metadata; names=[md.row_group(0).column(i).path_in_schema for i in range(md.row_group(0).num_columns)]
print([n for n in names if not n.startswith(('names.rules','names.common','sources','local','hierarchies','perspectives','capital','norms'))])
ix={n:i for i,n in enumerate(names)}
W=(-125.5,31.0,-101.5,49.5)
out=[]
for r in range(md.num_row_groups):
    rg=md.row_group(r); g=lambda n: rg.column(ix[n]).statistics
    if g('bbox.xmin').min > W[2] or g('bbox.xmax').max < W[0] or g('bbox.ymin').min > W[3] or g('bbox.ymax').max < W[1]: continue
    t=f.read_row_group(r, columns=['subtype','class','names','bbox','population','country','region']).to_pylist()
    for x in t:
        b=x['bbox']
        if x['subtype']!='locality' or x['country']!='US': continue
        if not (W[0]<=b['xmin']<=W[2] and W[1]<=b['ymin']<=W[3]): continue
        out.append(dict(name=(x['names'] or {}).get('primary'),cls=x['class'],pop=x['population'],region=x['region'],lng=b['xmin'],lat=b['ymin']))
json.dump(out,open('places.json','w'))
import collections; print(len(out), collections.Counter(o['cls'] for o in out), collections.Counter(o['region'] for o in out).most_common(15))

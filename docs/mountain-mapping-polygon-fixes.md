# Mountain Mapping: polygon follow-ups

Follow-up to the range-data research for `mountain-mapping.html` (`data/mountainRanges.json`). The first polygon pass is done: every range's `highPoint` now lies inside its own polygon, and no range shows a neighbour's summit as its own. What's left needs a decision or more research. Edit polygons with `polygon-editor.html`; its export keeps `highPoint`.

## Done in the first polygon pass

- **Moved or extended so the range's real high point is inside:**
  - Caribou Range: moved southwest of Palisades Reservoir.
  - Bull Valley Mountains, Conger Range: extended (Confusion Range trimmed to make room for Conger).
  - Little Snowy Mountains: extended west (Big Snowy Mountains trimmed).
- **Extended, and the high point switched to the true one:**
  - Lewis Range → Mount Cleveland.
  - Skeena Mountains → Shedin Peak.
  - Ochoco Mountains → Lookout Mountain.
  - Boise Mountains → Two Point Mountain (Smoky Mountains trimmed).
- **Trimmed so they stop covering a neighbour:**
  - Wilson Range: now just the ridge around Mount Boswell.
  - Sierra Madre and Park Range: split at the Wyoming line.
  - Tepee Mountains: the Colorado part removed.
  - Smoky Mountains: the Sawtooth lobe removed.
  - Boulder Mountains (ID): the White Clouds removed.
  - Vasquez Mountains: south of Jones Pass removed.
  - Hart Ranges: the Continental Ranges tip removed.
  - Owl Creek Mountains: east of Wind River Canyon removed.
  - Sacramento Mountains: Sierra Blanca excluded, so Cathey Peak stays the high point.

## Still open

| Range | Issue | Options |
|---|---|---|
| Continental Mountains | An obscure GNIS name for part of the Front Range. The polygon overlaps the Front Range and holds Grays, Torreys, Mount Blue Sky and Bierstadt | Drop the entry, or shrink it to a distinct sub-area |
| Williams Fork Mountains | Coon Hill (12,757 ft, ~39.689, -105.945), which SummitPost names as the high point, lies ~6 km east of the polygon. Peakbagger splits off a "South Williams Fork Mountains" with Ptarmigan Peak (the current high point) | Keep as is, or extend east to Coon Hill (now clear of the Vasquez polygon) |
| Goose Creek Mountains | Low confidence. The GNIS range point (41.626, -114.125) is ~7 km southwest of the polygon, and the polygon holds a higher Twin Peaks (~8,412 ft, 41.926, -113.864) that probably belongs to the Albion / Grouse Creek area | Re-research the extent, likely shift southwest, then re-pick the high point |
| Grass Mountains (ID) | The polygon is larger than the range as Lists of John / Idaho Climbing Guide define it: Patrick Butte, Bruin Mountain, Hard Butte and Granite Mountain are inside | Shrink around Peak 8180 once the range's extent is confirmed |
| Blue Mountains | Drawn as the umbrella range, so it contains the Wallowa, Elkhorn, Strawberry, Greenhorn, Aldrich, Ochoco and Maury polygons | Keep it as the umbrella (current), or trim it to the Blues proper |
| Rampart Range | Thunder Butte (9,837 ft), which some lists name as the high point, is ~5 km west of the polygon (~39.17, -105.20) | Extend west only if Thunder Butte should count |
| Dry Range | The highest ground inside (unnamed, ~6,530 ft) sits on the west edge and may belong to the Big Belt foothills | Trimming the west edge makes the 6,176 ft summit at 46.8136, -111.2241 the high point |
| Tunp Range | The high point shown, Lake Mountain (9,401 ft), is at the polygon's northern tip and may belong to the Salt River / Wyoming ranges | Trim the north tip if confirmed |

## Possible new entries

The trims left these ranges without a polygon of their own:

- **Snake River Range**: the old Caribou outline, northeast of Palisades Reservoir, high point Mount Baird (~10,025 ft).
- **White Cloud Mountains**: the area cut from Boulder Mountains (ID), high point Castle Peak (11,815 ft).
- **Bridger Mountains (WY)**: the area cut from Owl Creek, east of Wind River Canyon.
- **Sierra Blanca**: the area cut from the Sacramentos (11,981 ft).

Each would need the same research as the rest: high point, peaks and description.

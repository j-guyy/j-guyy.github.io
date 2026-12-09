# Mountain Mapping: proposed polygon fixes

Follow-up to the range-data research for `mountain-mapping.html` (`data/mountainRanges.json`). Every range now has a researched `highPoint`, `peaks` and `description`. The research also showed that some of the hand-drawn polygons are in the wrong place, too large, or overlap a neighbouring range. This file lists the changes proposed for a separate PR. Edit polygons with `polygon-editor.html`; its export keeps `highPoint`.

**How the high points were chosen.** For each range the research took the highest summit inside our polygon (checked by ray-cast point-in-polygon). Where the range's own, commonly cited high point lies outside the polygon, the real summit was kept and is flagged `"outside": true`. The popup then says "outside the drawn outline". Fixing a polygon below means:

1. Redraw the polygon.
2. Check that the listed high point falls inside it, then drop `"outside": true`.
3. Where a fix changes which summit is highest inside the polygon, update `highPoint`, `elevation` and the first entry of `peaks`.

Coordinates are `lat, lng`. Elevations are in feet.

## 1. Range high point outside the polygon (`"outside": true` today)

| Range | High point (should be inside) | Where it is | Proposed change |
|---|---|---|---|
| Caribou Range | Caribou Mountain, 9,803 ft (43.0934, -111.3116) | About 20 km away. The polygon sits **northeast** of Palisades Reservoir and covers the Snake River Range (Mount Baird ~10,025 ft, Palisades Peak); the Caribou Range is **southwest** of the reservoir | Move the polygon to about 42.95–43.45 N, 111.05–111.55 W, taking in Big Elk Mountain, Poker Peak and Black Mountain. Consider adding a **Snake River Range** entry for the current outline |
| Bull Valley Mountains | Lost Peak, 7,516 ft (37.4753, -113.9116) | About 7 km northwest; the polygon covers only the southeast half of the range. Gutz Peak (7,447 ft) is also outside | Extend west/northwest to about -114.0 at 37.5 N |
| Conger Range | Conger Mountain, 8,144 ft (39.2293, -113.7230) | About 4 km east of the east edge (-113.75); the polygon covers the low hills to the west | Move the east edge to about -113.70 |
| Little Snowy Mountains | Unnamed high point, 6,260 ft (46.7523, -109.1728) | About 2.3 km west of the edge; the highest ground inside is only ~5,940 ft | Extend west |

## 2. Range high point outside the polygon (a lower summit is shown instead)

These ranges show the highest summit inside the polygon. After the fix, switch `highPoint` to the true one.

| Range | Shown now | True high point | Proposed change |
|---|---|---|---|
| Lewis Range | Mount Stimson, 10,147 ft | **Mount Cleveland**, 10,469 ft (48.9249, -113.8482), ~4 km outside the northwest edge | Extend northwest to include Cleveland (and take it out of the Wilson Range, see section 3) |
| Skeena Mountains | Tsatia Mountain, 7,694 ft (PeakVisor only) | **Shedin Peak**, ~8,470 ft / 2,579–2,588 m (55.939, -127.480), ~19 km outside; Shelagyote and Motase are also outside | Extend east to about -126.9 and south to about 55.2 to take in the Atna, Sicintine and Babine ranges |
| Ochoco Mountains | Mount Pisgah, 6,816 ft | **Lookout Mountain**, 6,926 ft (44.327, -120.373), ~6 km south; Spanish Peak (6,871 ft) is also outside to the east | Extend south and east |
| Boise Mountains | Steel Mountain, 9,730 ft | **Two Point Mountain**, 10,124 ft (43.737, -114.977), ~17 km east | Extend east |
| Williams Fork Mountains | Ptarmigan Peak, 12,504 ft | **Coon Hill**, 12,757 ft (~39.689, -105.945), ~6 km east; it currently falls inside the **Vasquez** polygon | Optional: extend east to Coon Hill and trim Vasquez to match. Peakbagger treats this area as a separate "South Williams Fork Mountains" with Ptarmigan as its high point, so keeping Ptarmigan is defensible |
| Goose Creek Mountains | Judd Mountain, 7,884 ft (low confidence) | Unclear. The GNIS range point (41.626, -114.125) is ~7 km southwest of the polygon, and the polygon holds a higher Twin Peaks (~8,412 ft, 41.926, -113.864) that probably belongs to the Albion / Grouse Creek area | Re-check the range's extent, likely shift the polygon southwest, then re-pick the high point |

## 3. Polygon takes in a neighbouring range

These ranges show their own high point correctly. The polygon also covers a neighbour's (sometimes higher) summits, so shrink or trim it.

| Range | What it overlaps | Proposed change |
|---|---|---|
| Wilson Range | Mount Cleveland (Glacier NP's highest), Kaina Mountain, Miche Wabun Peak, Sofa Mountain, all Lewis Range | Shrink to the small border ridge around Mount Boswell: about 48.97–49.05 N, 113.80–113.90 W |
| Sierra Madre | Southern half reaches into Colorado's Park Range (Mount Zirkel Wilderness, summits to ~12,000 ft) | Shift north. The range runs to ~41.4 N, and Bridger Peak (41.1865, -107.0320) is only 0.4 km inside the north edge today |
| Tepee Mountains | Reaches far southeast into Moffat County, CO: Cold Spring Mountain, Diamond Peak (~9,666 ft), Pine Mountain, Bender Mountain | Shrink to about 40.97–41.06 N, 109.08–109.22 W |
| Smoky Mountains | Northwest lobe covers the southern Sawtooths (Mount Cramer, Decker, Thompson, Snowyside) | Trim the northwest lobe |
| Boulder Mountains (ID) | White Cloud Peaks (Castle Peak 11,815 ft, 44.040, -114.587), which are higher than Ryan Peak | Trim the north / northwest part, or add a **White Cloud Mountains** entry |
| Blue Mountains | Wallowa Mountains (Sacajawea Peak 9,838 ft), which have their own entry | Trim the Wallowa area out |
| Grass Mountains (ID) | Patrick Butte, Bruin Mountain, Hard Butte, Granite Mountain, usually assigned to neighbouring ranges | Shrink to the range as Lists of John / Idaho Climbing Guide define it, around Peak 8180 |
| Vasquez Mountains | Southern lobe, south of Jones Pass / Woods Creek, holds Front Range divide peaks (Pettingell Peak 13,559 ft, The Citadel, Hagar Mountain) and Coon Hill | Trim the south end |
| Continental Mountains | An obscure GNIS name for part of the Front Range. The polygon overlaps the Front Range polygon and holds Grays, Torreys, Mount Blue Sky and Bierstadt | Decide whether to keep it. Either drop the entry or shrink it to a distinct sub-area |
| Hart Ranges | South tip takes in Mount Sir Alexander and Mount Ida (Continental Ranges) | Trim the south end to about 54.1 N |
| Owl Creek Mountains | East end, east of Wind River Canyon (~108.2 W), covers the Bridger Mountains (Copper Mountain, Guffy Peak) | Trim the east end, or add a **Bridger Mountains (WY)** entry |
| Sacramento Mountains | North end (to 33.6 N) includes Sierra Blanca (11,981 ft), usually treated as its own range | Either trim north of the Rio Ruidoso and keep Cathey Peak (9,645 ft), or keep the broad definition and switch the high point to Sierra Blanca (33.3743, -105.8087) |

## 4. Smaller edge cases (no change needed unless redrawing nearby)

- **St. Joe Mountains**: Stevens Peak (6,838 ft) is ~3.3 km beyond the east end, but it sits on the Bitterroot crest and isn't usually counted. Latour Peak is correct.
- **Rampart Range**: Thunder Butte (9,837 ft), which some lists name as the high point, is ~5 km west of the polygon (~39.17, -105.20). Devils Head is shown. Extend west only if Thunder Butte should count.
- **Dry Range**: the highest ground inside (unnamed, ~6,530 ft) sits on the west edge and may belong to the Big Belt foothills. Trimming the west edge would make the 6,176 ft summit at 46.8136, -111.2241 the high point.
- **Tunp Range**: the high point shown, Lake Mountain (9,401 ft), is at the polygon's northern tip and may belong to the Salt River / Wyoming ranges.
- **West Elk Mountains**: also includes Ruby Range summits (Mount Owen, Purple Peak). They are lower than West Elk Peak, so there's no effect.

## Checklist for the polygon PR

- [ ] Redraw the polygons in sections 1–3 in `polygon-editor.html`.
- [ ] Re-run the point-in-polygon check for every `highPoint`, and clear `"outside": true` where it now falls inside.
- [ ] Update `highPoint` / `elevation` / `peaks[0]` for section 2 ranges whose true high point is now inside.
- [ ] Decide on the new entries suggested above (Snake River Range, White Cloud Mountains, Bridger Mountains (WY)) and on Continental Mountains.
- [ ] Delete this file once done.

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

## Done after the peak review

Reviewers checked every listed peak and high point against GNIS, Wikipedia, SummitPost, PeakVisor, Lists of John and BC Geographical Names (751 of 828 peaks confirmed in their range; 57 more are GNIS summits inside the outline that no source assigns to a range, and were kept).

- **Dropped:** Continental Mountains — no database knows a range by that name, and its peaks are the Front Range's.
- **High points corrected:** Hazelton → Howson Peak; Williams Fork → Coon Hill (polygon extended east to it); Valley Mountains → Stevens Benchmark (8,436 ft); Big Snowy (Greathouse Peak's position), Gros Ventre (Doubletop's position); elevations for Clover (Elly Mountain, 7,479 ft), Cricket, Tendoy, Apgar.
- **Tepee Mountains:** trimmed at the Utah line. Bender Mountain (~8,990 ft) is on the north rim of Browns Park, the eastern end of the Uinta uplift, not in the Tepees.
- **Sierra Madre:** kept split at the Wyoming line; the description notes that the range's overall top, Buck Mountain (11,396 ft), is counted with the Park Range here.
- **Peaks replaced or dropped:** ridges, cliffs, spires and duplicate names (Black Ridge, The Castles, Reade Hill, Benson Ridge, Knife Blade Ridge, Mud Springs Point, Cinnabar Mountain, Tash Peak), peaks of neighbouring ranges (Rabbit Ears Peak, Hahns Peak in the Park Range, Sawtell, Petticoat, Quigg, Sundance Mountain, Vimy, The Honeycombs, Pentagon, Silvertip, Bear Mountain (Ferris), Timber Hill, Ogden Mountain, Mount St. Patrick), and misspelt names (Little Joe Peak, Bald Butte, Tahoari, Mather Peaks, Elly Mountain, The Knees).

## Still open

| Range | Issue | Options |
|---|---|---|
| Goose Creek Mountains | Low confidence. The GNIS range point (41.626, -114.125) is ~7 km southwest of the polygon. Lists of John's "Goose Creek Mountains HP" (8,687 ft, 41.9265, -113.8062) falls inside the Albion Mountains polygon, so the two sources disagree on where one range ends | Re-research the extent, likely shift southwest, then re-pick the high point |
| Wilson Range | No database names a high point; after dropping Vimy Peak only Mount Boswell is listed | Find more peaks, or fold it into the Lewis Range |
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

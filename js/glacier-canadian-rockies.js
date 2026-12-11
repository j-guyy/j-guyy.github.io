// Route map for trip-reports/glacier-canadian-rockies.html.
// Draws the trip's Strava rides and hikes from data/glacier-canadian-rockies.json
// (encoded polylines, decoded here), coloured by sport, with a popup per
// activity and a marker for Lake Minnewanka. The drives between them weren't
// recorded: `drives` in the same file is each day's road route (OSRM through the
// day's stops, from home in Superior and back), drawn dashed underneath.

(function () {
    const SPORTS = {
        bike: { label: 'Rides', color: '#2f9bd6' },
        foot: { label: 'Hikes & runs', color: '#e0a526' }
    };
    const DRIVE = { label: 'Drives', color: '#3d4b59', swatch: '#9aa7b4' }; // dark on the map, light in the dark legend

    const PLACES = [
        { name: 'Lake Minnewanka', note: 'Where we got engaged · Jun 26', at: [51.2556, -115.4950], ring: true }
    ];

    function escapeHtml(value) {
        return String(value).replace(/[&<>"']/g, ch => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[ch]));
    }

    function fmt(n, digits) {
        return Number(n).toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
    }

    // Google encoded polyline -> [[lat, lng], …]
    function decode(str) {
        const points = [];
        let index = 0, lat = 0, lng = 0;
        while (index < str.length) {
            for (const axis of [0, 1]) {
                let result = 0, shift = 0, b;
                do {
                    b = str.charCodeAt(index++) - 63;
                    result |= (b & 0x1f) << shift;
                    shift += 5;
                } while (b >= 0x20);
                const delta = (result & 1) ? ~(result >> 1) : (result >> 1);
                if (axis === 0) lat += delta; else lng += delta;
            }
            points.push([lat / 1e5, lng / 1e5]);
        }
        return points;
    }

    function dateLabel(iso) {
        const [y, m, d] = iso.split('-').map(Number);
        return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    }

    function legend(map) {
        const control = L.control({ position: 'topright' });
        control.onAdd = function () {
            const div = L.DomUtil.create('div', 'trip-legend');
            div.innerHTML = Object.values(SPORTS).map(s =>
                `<div><span style="background:${s.color}"></span>${escapeHtml(s.label)}</div>`).join('') +
                `<div><span class="dashed" style="border-color:${DRIVE.swatch}"></span>${escapeHtml(DRIVE.label)}</div>`;
            return div;
        };
        control.addTo(map);
    }

    function init() {
        const el = document.getElementById('trip-map');
        if (!el || typeof L === 'undefined') return;

        const map = L.map(el, {
            zoomDelta: 1,          // +/− buttons, double-click; wheel zoom is js/fluid-zoom.js
            gestureHandling: true,
            tap: false
        });
        map.addControl(new L.Control.FullScreen());

        L.tileLayer('https://tile.thunderforest.com/outdoors/{z}/{x}/{y}.png?apikey=bc2ceac04cab454da559aaacefe3582f', {
            attribution: '&copy; <a href="http://www.thunderforest.com/">Thunderforest</a>, &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
            maxZoom: 22
        }).addTo(map);

        fetch('../data/glacier-canadian-rockies.json?v=20261211c')
            .then(r => { if (!r.ok) throw new Error(r.status); return r.json(); })
            .then(data => {
                const all = L.featureGroup();
                // Drives first, so the rides and hikes draw (and take clicks) on top
                (data.drives || []).forEach(d => {
                    L.polyline(decode(d.p), { color: DRIVE.color, weight: 3, opacity: 0.8, dashArray: '7 6' })
                        .bindPopup(`<strong>Day ${d.day} drive</strong><br>about ${fmt(d.mi, 0)} mi`)
                        .addTo(all);
                });
                data.activities.forEach(act => {
                    const color = (SPORTS[act.sport] || SPORTS.foot).color;
                    const route = decode(act.p);
                    // A wide transparent line underneath makes the route easy to tap.
                    const hit = L.polyline(route, { color, weight: 14, opacity: 0 });
                    const line = L.polyline(route, { color, weight: 4, opacity: 0.9 });
                    const popup = `<strong>Day ${act.day}: ${escapeHtml(act.name)}</strong><br>` +
                        `${escapeHtml(dateLabel(act.date))} · ${fmt(act.mi, 1)} mi · ${fmt(act.ft, 0)} ft<br>` +
                        `<a href="https://www.strava.com/activities/${encodeURIComponent(act.id)}" target="_blank" rel="noopener">View on Strava</a>`;
                    [hit, line].forEach(l => {
                        l.bindPopup(popup);
                        l.on('mouseover', () => line.setStyle({ weight: 7 }));
                        l.on('mouseout', () => line.setStyle({ weight: 4 }));
                        all.addLayer(l);
                    });
                });

                // Set the view before adding layers: Leaflet can't draw a path on a map without one.
                map.fitBounds(all.getBounds(), { padding: [20, 20] });
                all.addTo(map);

                PLACES.forEach(p => {
                    L.circleMarker(p.at, {
                        radius: 7, color: '#fff', weight: 2, fillColor: p.ring ? '#d4af37' : '#111', fillOpacity: 0.95
                    }).addTo(map).bindPopup(`<strong>${escapeHtml(p.name)}</strong><br>${escapeHtml(p.note)}`);
                });

                legend(map);
            })
            .catch(err => {
                console.error('Glacier / Canadian Rockies route map:', err);
                el.hidden = true;
            });
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
})();

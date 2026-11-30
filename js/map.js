// US map view of us-dashboard.html. js/dashboard.js owns the data (metros,
// highPoints, nationalParks, visitedStates, capitals) and calls USMap.render() the first
// time the Map view is opened, and again after an edit changes the data.
// d3 + topojson are loaded on demand so the Tables view never downloads them.

const USMap = (() => {
    // Exact-version CDN files, checked against their hash (Subresource
    // Integrity) like the site's <script> tags.
    const SCRIPTS = [
        { src: 'https://cdnjs.cloudflare.com/ajax/libs/d3/7.9.0/d3.min.js',
          integrity: 'sha384-CjloA8y00+1SDAUkjs099PVfnY2KmDC2BZnws9kh8D/lX1s46w6EPhpXdqMfjK6i' },
        { src: 'https://cdnjs.cloudflare.com/ajax/libs/topojson/3.0.2/topojson.min.js',
          integrity: 'sha384-9dCJK6nh7skY14HrcvlLYlFga9/MehJjL9ONWRflmiXNRuf8p2jiF4Y5PR881PTq' }
    ];
    let libs = null;
    let controlsReady = false;

    function loadScript({ src, integrity }) {
        return new Promise((resolve, reject) => {
            const el = document.createElement('script');
            el.integrity = integrity;
            el.crossOrigin = 'anonymous';
            el.src = src;
            el.onload = resolve;
            el.onerror = () => reject(new Error('Failed to load ' + src));
            document.head.appendChild(el);
        });
    }

    function loadLibs() {
        // In order: topojson doesn't need d3, but keep it simple and predictable.
        if (!libs) {
            libs = SCRIPTS.reduce((p, src) => p.then(() => loadScript(src)), Promise.resolve())
                .catch(err => { libs = null; throw err; });
        }
        return libs;
    }

    async function render() {
        const mapEl = document.getElementById('combined-map');
        try {
            await loadLibs();
        } catch (err) {
            console.error(err);
            mapEl.textContent = 'Error loading map. Please try again later.';
            return;
        }
        // The legend box and the layer buttons show only beside a drawn map
        // (they start hidden in us-dashboard.html, and stay hidden if the
        // draw below fails).
        const legendEl = document.getElementById('map-legend');
        const controlsEl = document.querySelector('#map-view .map-controls');
        legendEl.hidden = true;
        controlsEl.hidden = true;
        mapEl.innerHTML = '';
        legendEl.innerHTML = '';
        await createCombinedMap();
        if (!controlsReady) {
            setupToggleButtons();
            controlsReady = true;
        }
        applyCategoryVisibility();
        legendEl.hidden = false;
        controlsEl.hidden = false;
    }

    return { render };
})();

function createCombinedMap() {
    const width = 960;
    const height = 600;

    const svgEl = d3.select("#combined-map")
        .append("svg")
        .attr("viewBox", `0 0 ${width} ${height}`)
        .attr("preserveAspectRatio", "xMidYMid meet");
    // Everything is drawn into one layer that the zoom transforms.
    const svg = svgEl.append("g").attr("class", "zoom-layer");
    setupMapZoom(svgEl, svg, width, height);

    const projection = d3.geoAlbersUsa()
        .translate([width / 2, height / 2])
        .scale(1200);

    const path = d3.geoPath().projection(projection);

    // Create a tooltip div
    const tooltip = d3.select("#combined-map").append("div")
        .attr("class", "tooltip")
        .style("opacity", 0)
        .style("position", "absolute")
        .style("pointer-events", "none");

    // Load US map data
    return d3.json("https://cdn.jsdelivr.net/npm/us-atlas@3/states-10m.json")
        .then(function (us) {
            svg.append("g")
                .selectAll("path")
                .data(topojson.feature(us, us.objects.states).features)
                .enter().append("path")
                .attr("class", d => {
                    const stateName = d.properties.name;
                    return `state ${visitedStates[stateName] ? 'visited' : 'not-visited'}`;
                })
                .attr("d", path);

            // Every state visited: the states turn gold and a badge says so.
            const stateNames = Object.keys(visitedStates || {});
            const allStates = stateNames.length > 0 && stateNames.every(n => visitedStates[n]);
            const mapBox = document.getElementById('combined-map');
            mapBox.classList.toggle('all-states', allStates);
            if (allStates) {
                const badge = document.createElement('div');
                badge.className = 'us-map-complete';
                badge.innerHTML = `<span aria-hidden="true">★</span> All ${stateNames.length} states <b>${stateNames.length}/${stateNames.length}</b>`;
                mapBox.appendChild(badge);
            }

            // Add metros (circles) - filter out metros with invalid coordinates
            const validMetros = metros.filter(d => d.coords && Array.isArray(d.coords) && d.coords.length === 2 && !isNaN(d.coords[0]) && !isNaN(d.coords[1]));
            svg.selectAll(".city-dot")
                .data(validMetros)
                .enter().append("circle")
                .attr("class", d => `city-dot ${d.visited ? 'visited' : 'not-visited'} ${d.rank <= 100 ? 'top-100' : 'top-200'}`)
                .attr("cx", d => {
                    const projected = projection(d.coords);
                    return projected ? projected[0] : 0;
                })
                .attr("cy", d => {
                    const projected = projection(d.coords);
                    return projected ? projected[1] : 0;
                })
                .on("mouseover", function (event, d) {
                    handleMouseOver(this, event, d, tooltip, 'metro');
                })
                .on("mouseout", function () {
                    handleMouseOut(this, tooltip, 'metro');
                })
                .on("click", function (event, d) {
                    handleClick(d, 'metro');
                });

            // Add high points (triangles) - filter out points with invalid coordinates
            const validHighPoints = highPoints.filter(d => d.coords && Array.isArray(d.coords) && d.coords.length === 2 && !isNaN(d.coords[0]) && !isNaN(d.coords[1]));
            // Triangles and stars are placed by a wrapping <g>: css/map.css's zoom
            // `scale` would otherwise also scale a translate on the shape itself,
            // pulling every marker toward the map's top-left corner when zoomed.
            svg.selectAll(".high-point-triangle")
                .data(validHighPoints)
                .enter().append("g")
                .attr("transform", d => {
                    const projected = projection(d.coords);
                    return projected ? `translate(${projected[0]}, ${projected[1]})` : 'translate(0, 0)';
                })
                .append("path")
                .attr("class", d => `high-point-triangle ${d.visited ? 'visited' : 'not-visited'}`)
                .attr("d", d3.symbol().type(d3.symbolTriangle).size(100))
                .on("mouseover", function (event, d) {
                    handleMouseOver(this, event, d, tooltip, 'highpoint');
                })
                .on("mouseout", function () {
                    handleMouseOut(this, tooltip, 'highpoint');
                })
                .on("click", function (event, d) {
                    handleClick(d, 'highpoint');
                });

            // Add national parks (squares) - filter out parks with invalid coordinates
            const validNationalParks = nationalParks.filter(d => d.coords && Array.isArray(d.coords) && d.coords.length === 2 && !isNaN(d.coords[0]) && !isNaN(d.coords[1]));
            svg.selectAll(".national-park-square")
                .data(validNationalParks)
                .enter().append("rect")
                .attr("class", d => `national-park-square ${d.visited ? 'visited' : 'not-visited'}`)
                .attr("x", d => {
                    const projected = projection(d.coords);
                    return projected ? projected[0] - 5 : -5;
                })
                .attr("y", d => {
                    const projected = projection(d.coords);
                    return projected ? projected[1] - 5 : -5;
                })
                .attr("width", 10)
                .attr("height", 10)
                .on("mouseover", function (event, d) {
                    handleMouseOver(this, event, d, tooltip, 'park');
                })
                .on("mouseout", function () {
                    handleMouseOut(this, tooltip, 'park');
                })
                .on("click", function (event, d) {
                    handleClick(d, 'park');
                });

            // Add state capitals (stars)
            svg.selectAll(".capital-star")
                .data(capitals.filter(d => projection(d.coords)))
                .enter().append("g")
                .attr("transform", d => `translate(${projection(d.coords).join(', ')})`)
                .append("path")
                .attr("class", d => `capital-star ${d.visited ? 'visited' : 'not-visited'}`)
                .attr("d", d3.symbol().type(d3.symbolStar).size(90))
                .on("mouseover", function (event, d) {
                    handleMouseOver(this, event, d, tooltip, 'capital');
                })
                .on("mouseout", function () {
                    handleMouseOut(this, tooltip, 'capital');
                });

            createLegend();
        })
        .catch(function (error) {
            console.error("Error loading or parsing data:", error);
            document.getElementById("combined-map").innerHTML = "Error loading map. Please try again later.";
        });
}

// Pinch / drag / double-tap zoom, plus +/− buttons. The phone app's WebView
// has no browser pinch-zoom, so without this the map could not be zoomed at
// all there. Markers keep their on-screen size (css/map.css divides them by
// --k) so zooming in separates crowded ones instead of just enlarging them.
// Plain mouse-wheel scrolling still scrolls the page; ctrl/⌘ + wheel (and a
// trackpad pinch, which arrives as ctrl + wheel) zooms. While the map is at
// full extent, one finger scrolls the page; once zoomed in it pans the map.
function setupMapZoom(svgEl, layer, width, height) {
    const MAX_ZOOM = 12;
    let k = 1;
    const zoom = d3.zoom()
        .scaleExtent([1, MAX_ZOOM])
        .translateExtent([[0, 0], [width, height]])
        .extent([[0, 0], [width, height]])
        .filter(event => {
            if (event.type === 'wheel') return event.ctrlKey || event.metaKey;
            if (event.type === 'touchstart') return event.touches.length > 1 || k > 1;
            return (!event.ctrlKey || event.type === 'wheel') && !event.button;
        })
        .on('zoom', event => {
            k = event.transform.k;
            layer.attr('transform', event.transform);
            svgEl.style('--k', k);
            // Let the page scroll under one finger only while fully zoomed out.
            svgEl.style('touch-action', k > 1 ? 'none' : 'pan-x pan-y');
            reset.property('hidden', k <= 1.001);
        });
    svgEl.call(zoom).style('touch-action', 'pan-x pan-y');

    const controls = d3.select('#combined-map').append('div').attr('class', 'us-map-zoom');
    const button = (label, title, onClick) => controls.append('button')
        .attr('type', 'button').attr('aria-label', title).attr('title', title)
        .text(label).on('click', onClick);
    button('+', 'Zoom in', () => svgEl.transition().duration(250).call(zoom.scaleBy, 2));
    button('−', 'Zoom out', () => svgEl.transition().duration(250).call(zoom.scaleBy, 0.5));
    const reset = button('⤢', 'Reset zoom', () => svgEl.transition().duration(300).call(zoom.transform, d3.zoomIdentity))
        .property('hidden', true);
}

function handleMouseOver(element, event, d, tooltip, type) {
    // Handle element scaling/size changes (unchanged)
    if (type === 'highpoint') {
        d3.select(element).attr("d", d3.symbol().type(d3.symbolTriangle).size(200));
    } else if (type === 'capital') {
        d3.select(element).attr("d", d3.symbol().type(d3.symbolStar).size(180));
    } else if (type === 'park') {
        d3.select(element)
            .attr("width", 15)
            .attr("height", 15)
            .attr("x", function () {
                return parseFloat(d3.select(this).attr("x")) - 2.5;
            })
            .attr("y", function () {
                return parseFloat(d3.select(this).attr("y")) - 2.5;
            });
    }

    // Show tooltip
    tooltip.transition()
        .duration(200)
        .style("opacity", .9);

    let tooltipContent = type === 'metro'
        ? `<strong>${d.name}, ${d.state}</strong><br/>${d.visited ? 'Visited' : 'Not Visited'}`
        : type === 'highpoint'
            ? `<strong>${d.name}, ${d.state}</strong><br/>${d.elevation} ft<br/>${d.visited ? 'Summited' : 'Not Summited'}`
            : type === 'capital'
            ? `<strong>${d.name}, ${d.state}</strong><br/>State capital<br/>${d.visited ? 'Visited' : 'Not Visited'}`
            : `<strong>${d.name} NP</strong><br/>${d.state}<br/>${d.visited ? 'Visited' : 'Not Visited'}`;

    tooltip.html(tooltipContent);

    // Get map container bounds
    const mapContainer = d3.select("#combined-map").node();
    const mapBounds = mapContainer.getBoundingClientRect();

    // Get mouse position relative to map container
    const mouseX = event.clientX - mapBounds.left;
    const mouseY = event.clientY - mapBounds.top;

    const tooltipWidth = tooltip.node().offsetWidth;
    const tooltipHeight = tooltip.node().offsetHeight;

    // Calculate position
    let left = mouseX + 15;
    let top = mouseY + 15;

    // Adjust if tooltip would go off the right side of the map
    if (left + tooltipWidth > mapBounds.width) {
        left = mouseX - tooltipWidth - 15;
    }

    // Adjust if tooltip would go off the bottom of the map
    if (top + tooltipHeight > mapBounds.height) {
        top = mouseY - tooltipHeight - 15;
    }

    // Set position relative to map container
    tooltip
        .style("left", left + "px")
        .style("top", top + "px");
}


function handleMouseOut(element, tooltip, type) {
    if (type === 'metro') {
    } else if (type === 'highpoint') {
        d3.select(element).attr("d", d3.symbol().type(d3.symbolTriangle).size(100));
    } else if (type === 'capital') {
        d3.select(element).attr("d", d3.symbol().type(d3.symbolStar).size(90));
    } else if (type === 'park') {
        d3.select(element)
            .attr("width", 10)
            .attr("height", 10)
            .attr("x", function () {
                return parseFloat(d3.select(this).attr("x")) + 2.5;
            })
            .attr("y", function () {
                return parseFloat(d3.select(this).attr("y")) + 2.5;
            });
    }

    tooltip.transition()
        .duration(500)
        .style("opacity", 0);
}

function handleClick(d, type) {
    // Click functionality removed - no longer opens Wikipedia links
    // Items are still clickable but don't perform any action
}

function createLegend() {
    const legend = d3.select("#map-legend")
        .append("svg")
        .attr("class", "us-map-legend")
        .attr("width", 180)
        .attr("height", 205);

    const legendData = [
        { shape: "circle", color: "#4CAF50", label: "Metro - Visited", category: "Metro" },
        { shape: "circle", color: "#f44336", label: "Metro - Not Visited", category: "Metro" },
        { shape: "triangle", color: "#4CAF50", label: "High Point - Summited", category: "High Point" },
        { shape: "triangle", color: "#f44336", label: "High Point - Not Summited", category: "High Point" },
        { shape: "star", color: "#4CAF50", label: "Capital - Visited", category: "Capital" },
        { shape: "star", color: "#f44336", label: "Capital - Not Visited", category: "Capital" },
        { shape: "square", color: "#4CAF50", label: "National Park - Visited", category: "National Park" },
        { shape: "square", color: "#f44336", label: "National Park - Not Visited", category: "National Park" }
    ];

    const legendItems = legend.selectAll(".legend-item")
        .data(legendData)
        .enter().append("g")
        .attr("class", "legend-item")
        .attr("data-category", d => d.category)
        .attr("transform", (d, i) => `translate(5, ${i * 25 + 5})`);

    legendItems.each(function (d) {
        const g = d3.select(this);

        if (d.shape === "circle") {
            g.append("circle")
                .attr("cx", 8)
                .attr("cy", 8)
                .attr("r", 5)
                .style("fill", d.color);
        } else if (d.shape === "triangle") {
            g.append("path")
                .attr("d", d3.symbol().type(d3.symbolTriangle).size(50))
                .attr("transform", "translate(8, 8)")
                .style("fill", d.color);
        } else if (d.shape === "star") {
            g.append("path")
                .attr("d", d3.symbol().type(d3.symbolStar).size(60))
                .attr("transform", "translate(8, 8)")
                .style("fill", d.color);
        } else if (d.shape === "square") {
            g.append("rect")
                .attr("x", 3)
                .attr("y", 3)
                .attr("width", 10)
                .attr("height", 10)
                .style("fill", d.color);
        }

        g.append("text")
            .attr("x", 20)
            .attr("y", 12)
            .text(d.label)
            .style("font-size", "10px")
            .attr("alignment-baseline", "middle");
    });
}

// Which marker categories are shown; survives a re-render after an edit.
const MAP_CATEGORIES = [
    { selector: '.city-dot.top-100', button: 'toggle-metros', label: 'Top 100 Metros', visible: true },
    { selector: '.city-dot.top-200', button: 'toggle-additional-metros', label: 'Additional Metros', visible: false },
    { selector: '.high-point-triangle', button: 'toggle-highpoints', label: 'High Points', visible: true },
    { selector: '.capital-star', button: 'toggle-capitals', label: 'Capitals', visible: true },
    { selector: '.national-park-square', button: 'toggle-parks', label: 'National Parks', visible: true }
];

function setupToggleButtons() {
    MAP_CATEGORIES.forEach(cat => {
        document.getElementById(cat.button).addEventListener('click', () => {
            cat.visible = !cat.visible;
            applyCategoryVisibility();
        });
    });
}

function applyCategoryVisibility() {
    MAP_CATEGORIES.forEach(cat => {
        document.querySelectorAll(`#combined-map ${cat.selector}`).forEach(el => {
            el.style.display = cat.visible ? '' : 'none';
        });
        updateButtonState(document.getElementById(cat.button), cat.visible, cat.label);
    });
}

function updateButtonState(button, isVisible, categoryName) {
    button.classList.toggle('inactive', !isVisible);
    button.textContent = `${isVisible ? 'Hide' : 'Show'} ${categoryName}`;
}

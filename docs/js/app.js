// Hand-written JS, not an R/Python web layer: the OD matrix is pre-split into a few
// thousand per-station JSON files per year (see scripts/build_od_data.py) and fetched
// lazily as the user picks stations or draws a shape. That rules out crosstalk/ojs, which
// ship one shared dataset to the browser up front, and a full Shiny/Dash server is
// overkill for a GitHub Pages static site with no server-side state.

// CON and PRN are reserved Windows filenames; build script prefixes them with _
const WIN_RESERVED = new Set(['CON','PRN','AUX','NUL','COM0','COM1','COM2','COM3','COM4','COM5','COM6','COM7','COM8','COM9','LPT0','LPT1','LPT2','LPT3','LPT4','LPT5','LPT6','LPT7','LPT8','LPT9']);
function safeFilename(tlc) { return WIN_RESERVED.has(tlc.toUpperCase()) ? `_${tlc}` : tlc; }

// --- years: which ODM year is on show, and which (if any) it's compared against ---
let years = [];          // ["2024-25", "2025-26"], oldest first, from meta.json
let currentYear = null;  // the year being viewed
let compareYear = null;  // the baseline year, or null when not comparing
const pairsCache = {};   // { "2025-26/KGX": Promise<[[dest, journeys], ...]> } — avoids re-fetching OD files

// Every OD row below carries a baseline: pairs are [dest, journeys, base] and edges are
// [origin, dest, journeys, base]. base is null when not comparing, and 0 for a route
// with no journeys in the baseline year.

let map, stationLayer, odLayer;
let stations = {};       // { TLC: { n, la, lo } }
let stationMarkers = {}; // { TLC: L.circleMarker }
let tlcByName = {};      // { "Station Name": TLC }
let selectedOrigin = null;
let currentPairs = [];   // [[dest, journeys, base], ...], busiest first
let originComparing = false; // whether currentPairs was loaded with a baseline
let displayLimit = 15;   // number of top destinations to show; Infinity = all
let destFilter = null;   // TLC string when filtering to a single destination, else null
let reverseJourneys = null; // [journeys, base] for destFilter → origin, or null while loading
let originLoadToken = 0; // guards a stale async load against a newer one superseding it

// --- circle mode: pick a point + radius to analyse journeys in that area ---
let circleShapeLayer, circleOdLayer; // the circle itself, and its drawn OD lines
let circle = null;          // L.Circle, or null when no circle is active
let placingCircle = false;  // true while waiting for the user to click the map to set/move the centre
let circleRadiusKm = 10;    // current radius, editable via the panel's number input
let circleDisplayLimit = 15; // how many "both" routes to draw, busiest first; Infinity = all
let circleStats = null;     // see groupStats()
let circleComputeToken = 0; // guards a stale async recompute against a newer one superseding it

// --- polygon mode: draw an arbitrary shape to analyse journeys within it ---
let polygonShapeLayer, polygonOdLayer; // the polygon (or in-progress preview), and its drawn OD lines
let polygon = null;             // L.Polygon, or null when no polygon is active
let placingPolygon = false;     // true while the user is clicking out vertices
let polygonPoints = [];         // L.LatLng[] placed so far, before the shape is finished
let polygonDisplayLimit = 15;   // how many "both" routes to draw, busiest first; Infinity = all
let polygonStats = null;        // see groupStats()
let polygonComputeToken = 0;    // guards a stale async recompute against a newer one superseding it

const STATION_STYLE = { radius: 3, fillColor: '#607d8b', color: '#37474f', weight: 0.5, fillOpacity: 0.8 };
const ORIGIN_STYLE  = { radius: 8, fillColor: '#fdd835', color: '#fff', weight: 1.5, fillOpacity: 1 };
const LINE_STATION_STYLE = { radius: 4, fillColor: '#66bb6a', color: '#2e7d32', weight: 1, fillOpacity: 0.9 };

// --- line mode: pick a named line to see journey stats for its stations ---
let lineShapeLayer, lineOdLayer;   // the route backbone, and its drawn "both ends on the line" OD edges
let lines = {};              // { "Line Name": [tlc, ...] } in route order, from lines.json
let selectedLine = null;     // line name string, or null when no line is selected
let lineDisplayLimit = 15;   // how many "both" routes to draw, busiest first; Infinity = all
let lineStatsData = null;    // see groupStats()
let lineComputeToken = 0;    // guards a stale async recompute against a newer one superseding it

// =====================================================================
// Shared helpers — colour, formatting, data loading, drawing
// =====================================================================

// --- volume ramp: blue → cyan → orange → red (log-scaled) ---
const JOURNEY_STOPS = [
    [0,   79, 195, 247],
    [0.5, 79, 195, 247],
    [0.7, 255, 152,   0],
    [1,   229,  57,  53],
];

// --- change ramp, ColorBrewer RdBu with a grey midpoint (pale RdBu centre vanishes on the street map): red = fewer journeys than the baseline year, blue = more ---
const CHANGE_STOPS = [
    [0,    178,  24,  43],
    [0.25, 239, 138,  98],
    [0.5,  170, 170, 170],
    [0.75, 103, 169, 207],
    [1,     33, 102, 172],
];

function rampColor(stops, ratio) {
    let lo = stops[0], hi = stops[stops.length - 1];
    for (let i = 0; i < stops.length - 1; i++) {
        if (ratio >= stops[i][0] && ratio <= stops[i + 1][0]) { lo = stops[i]; hi = stops[i + 1]; break; }
    }
    const t = lo[0] === hi[0] ? 0 : (ratio - lo[0]) / (hi[0] - lo[0]);
    return `rgb(${Math.round(lo[1]+t*(hi[1]-lo[1]))},${Math.round(lo[2]+t*(hi[2]-lo[2]))},${Math.round(lo[3]+t*(hi[3]-lo[3]))})`;
}

function journeyColor(ratio) { return rampColor(JOURNEY_STOPS, ratio); }

// --- year-on-year changes mostly fall within ±10%, so the ramp saturates early: −20% or worse is full red, +25% or more full blue (equal distances on a log scale) ---
const CHANGE_SATURATION = Math.log2(1.25);

function changeColor(journeys, base) {
    const t = Math.max(-1, Math.min(1, Math.log2((journeys + 1) / (base + 1)) / CHANGE_SATURATION));
    return rampColor(CHANGE_STOPS, (t + 1) / 2);
}

function logRatio(journeys, logMax) {
    return logMax > 0 ? Math.log10(journeys + 1) / logMax : 0;
}

function yearLabel(year) { return year ? year.replace('-', '/') : ''; }

function fmt(n) { return n.toLocaleString(); }

// --- what "busiest" means: this year's journeys, or the larger of the two years when comparing, so a route that collapsed still ranks ---
function rankValue(journeys, base) { return base === null ? journeys : Math.max(journeys, base); }

// --- "+4.2%", "−12.0%", "new", or "" when not comparing ---
function changeText(journeys, base) {
    if (base === null) return '';
    if (base === 0) return journeys > 0 ? 'new' : '±0%';
    const pct = (journeys - base) / base * 100;
    return `${pct >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(1)}%`;
}

// --- a journey count for the panel, with a coloured change badge when comparing ---
function journeysHtml(journeys, base) {
    if (base === null) return fmt(journeys);
    const cls = journeys > base ? 'up' : journeys < base ? 'down' : 'flat';
    return `${fmt(journeys)} <span class="change ${cls}" title="${fmt(base)} in ${yearLabel(compareYear)}">${changeText(journeys, base)}</span>`;
}

function journeysTooltip(journeys, base) {
    if (base === null) return `${fmt(journeys)} journeys`;
    return `${fmt(journeys)} journeys in ${yearLabel(currentYear)}<br>`
        + `${fmt(base)} in ${yearLabel(compareYear)} (${changeText(journeys, base)})`;
}

// --- sums column i (journeys) and i + 1 (base) of a list of rows; base stays null when not comparing ---
function totals(rows, i, comparing) {
    const journeys = rows.reduce((sum, r) => sum + r[i], 0);
    const base = comparing ? rows.reduce((sum, r) => sum + r[i + 1], 0) : null;
    return [journeys, base];
}

function topN(rows, limit) {
    return limit === Infinity ? rows : rows.slice(0, limit);
}

function setHtml(id, html) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = html;
}

// --- one year's raw pairs for one origin; a missing file counts as no journeys ---
function fetchYearPairs(year, tlc) {
    const key = `${year}/${tlc}`;
    if (!pairsCache[key]) {
        pairsCache[key] = fetch(`od-data/${year}/${safeFilename(tlc)}.json`)
            .then(resp => resp.ok ? resp.json() : [])
            .catch(() => []);
    }
    return pairsCache[key];
}

// --- an origin's pairs for the year on show, joined to the baseline year's when comparing ---
async function loadPairs(tlc) {
    if (!compareYear) {
        const current = await fetchYearPairs(currentYear, tlc);
        return current.map(([dest, j]) => [dest, j, null]);
    }
    const [current, base] = await Promise.all([fetchYearPairs(currentYear, tlc), fetchYearPairs(compareYear, tlc)]);
    return mergeYears(current, base);
}

// --- joins two years on destination; a route missing from one year counts as 0 there ---
function mergeYears(current, base) {
    const merged = new Map(current.map(([dest, j]) => [dest, [dest, j, 0]]));
    for (const [dest, b] of base) {
        if (merged.has(dest)) merged.get(dest)[2] = b;
        else merged.set(dest, [dest, 0, b]);
    }
    return [...merged.values()].sort((x, y) => rankValue(y[1], y[2]) - rankValue(x[1], x[2]));
}

// --- totals journeys starting at any of tlcs, and those that also end at one of them ---
async function groupStats(tlcs) {
    const comparing = compareYear !== null;
    const inSet = new Set(tlcs);
    const outboundLists = await Promise.all(tlcs.map(loadPairs));

    let startJourneys = 0, startBase = 0; // every journey starting in the group, to any destination
    const bothEdges = [];                 // [[origin, dest, journeys, base], ...] staying within the group

    tlcs.forEach((tlc, i) => {
        for (const [dest, j, b] of outboundLists[i]) {
            startJourneys += j;
            startBase += b ?? 0;
            if (inSet.has(dest)) bothEdges.push([tlc, dest, j, b]);
        }
    });
    bothEdges.sort((x, y) => rankValue(y[2], y[3]) - rankValue(x[2], x[3])); // busiest first, so "top N" and the colour ramp both make sense

    return {
        stations: tlcs,
        comparing,
        start: [startJourneys, comparing ? startBase : null],
        both: totals(bothEdges, 2, comparing),
        bothEdges,
    };
}

// --- width scale is fixed to the busiest edge overall, regardless of how many are shown ---
function logMaxFor(edges) {
    return edges.length ? Math.log10(rankValue(edges[0][2], edges[0][3]) + 1) : 1;
}

// --- draws OD lines: width by volume, colour by volume or, when comparing, by change ---
function drawEdges(layer, edges, logMax) {
    layer.clearLayers();

    for (const [o, d, journeys, base] of edges) {
        const os = stations[o], ds = stations[d];
        if (!os || !ds) continue;

        const ratio = logRatio(rankValue(journeys, base), logMax);
        const line = L.polyline([[os.la, os.lo], [ds.la, ds.lo]], {
            color: base === null ? journeyColor(ratio) : changeColor(journeys, base),
            weight: 0.5 + ratio * 4,
            opacity: 0.2 + ratio * 0.7,
        });
        line.bindTooltip(`<strong>${os.n} → ${ds.n}</strong><br>${journeysTooltip(journeys, base)}`, { sticky: true });
        line.on('mouseover', function () { this.setStyle({ weight: this.options.weight + 1.5 }); });
        line.on('mouseout',  function () { this.setStyle({ weight: this.options.weight - 1.5 }); });
        line.addTo(layer);
    }
}

// --- Top 15/50/100/All buttons plus slider; limit null means a single-destination filter is on ---
function limitControlsHtml(prefix, title, limit, total, setter) {
    const sliderVal = limit === null ? 0 : (limit === Infinity ? total : Math.min(limit, total));
    const label = limit === null ? '—' : (limit === Infinity ? `All (${fmt(total)})` : fmt(sliderVal));
    const button = (n, text) =>
        `<button class="btn btn-sm ${limit === n ? 'btn-primary' : 'btn-outline-secondary'} flex-fill" onclick="${setter}(${n})">${text}</button>`;

    return `
      <div class="mb-3">
        <div class="d-flex justify-content-between text-muted mb-1" style="font-size:0.7rem">
          <label for="${prefix}-limit-slider" class="mb-0">${title}</label>
          <span id="${prefix}-limit-label" class="text-info fw-semibold">${label}</span>
        </div>
        <div class="d-flex gap-1 mb-2">
          ${button(15, 'Top 15')}${button(50, 'Top 50')}${button(100, 'Top 100')}${button(Infinity, 'All')}
        </div>
        <input id="${prefix}-limit-slider" type="range" class="form-range" min="1" max="${Math.max(total, 1)}" value="${sliderVal}" ${limit === null ? 'disabled' : ''} />
      </div>`;
}

// --- reads a limit slider, updates its label, and returns the new limit (Infinity at the far end) ---
function readLimitSlider(e, prefix, total) {
    const val = parseInt(e.target.value, 10);
    const atMax = val >= total;
    setHtml(`${prefix}-limit-label`, atMax ? `All (${fmt(total)})` : fmt(val));
    return atMax ? Infinity : val;
}

// --- stats + limit controls shared by circle, polygon and line mode; values filled by refreshGroupStats() ---
function groupPanelHtml(prefix, title, place, stats, limit, setter) {
    const row = (label, suffix) => `
        <div class="stat-row">
          <span class="stat-label">${label}</span>
          <span class="stat-value" id="${prefix}-${suffix}"></span>
        </div>`;

    return `
      <div class="origin-name">${title}</div>
      <div class="mb-3">
        ${row(`Stations ${place}`, 'station-count')}
        ${row(`Journeys starting ${place}`, 'start-journeys')}
        ${row(`Start &amp; end ${place} (all routes)`, 'both-journeys')}
        ${row('Routes shown', 'routes-shown')}
        ${row('Journeys shown', 'journeys-shown')}
      </div>
      ${limitControlsHtml(prefix, 'Routes shown (busiest first)', limit, stats.bothEdges.length, setter)}`;
}

function refreshGroupStats(prefix, stats, limit) {
    const { stations: sList, comparing, start, both, bothEdges } = stats;
    const visible = topN(bothEdges, limit);
    setHtml(`${prefix}-station-count`, fmt(sList.length));
    setHtml(`${prefix}-start-journeys`, journeysHtml(...start));
    setHtml(`${prefix}-both-journeys`, journeysHtml(...both));
    setHtml(`${prefix}-routes-shown`, `${fmt(visible.length)} / ${fmt(bothEdges.length)}`);
    setHtml(`${prefix}-journeys-shown`, journeysHtml(...totals(visible, 2, comparing)));
}

// --- permanent label on a drawn circle or polygon, giving an at-a-glance summary ---
function shapeTooltipHtml(stats, noun) {
    const { stations: sList, start, both } = stats;
    const change = ([j, b]) => b === null ? '' : ` (${changeText(j, b)})`;
    return `<strong>${fmt(sList.length)}</strong> station${sList.length === 1 ? '' : 's'}<br>`
        + `${fmt(start[0])} journeys start here${change(start)}<br>`
        + `${fmt(both[0])} stay within the ${noun}${change(both)}`;
}

// =====================================================================
// Year selection
// =====================================================================

// --- reads the built years from meta.json; false if there are none ---
async function loadYears() {
    try {
        const resp = await fetch('meta.json');
        if (resp.ok) years = (await resp.json()).years ?? [];
    } catch {
        years = [];
    }
    if (!years.length) return false;

    currentYear = years[years.length - 1]; // latest year by default, no comparison

    const yearSelect = document.getElementById('year-select');
    for (const year of years) yearSelect.add(new Option(yearLabel(year), year));
    yearSelect.value = currentYear;
    yearSelect.addEventListener('change', () => { currentYear = yearSelect.value; onYearsChanged(); });

    const compareSelect = document.getElementById('compare-select');
    compareSelect.addEventListener('change', () => { compareYear = compareSelect.value || null; onYearsChanged(); });
    if (years.length < 2) document.getElementById('compare-wrap').style.display = 'none';

    updateYearControls();
    return true;
}

// --- compare list offers every year but the one on show; header label and legend follow the choice ---
function updateYearControls() {
    if (compareYear === currentYear) compareYear = null;

    const compareSelect = document.getElementById('compare-select');
    compareSelect.innerHTML = '';
    compareSelect.add(new Option('No comparison', ''));
    for (const year of years) {
        if (year !== currentYear) compareSelect.add(new Option(yearLabel(year), year));
    }
    compareSelect.value = compareYear ?? '';

    document.getElementById('panel-year').textContent = compareYear
        ? `${yearLabel(currentYear)} estimates, change against ${yearLabel(compareYear)}`
        : `Based on ${yearLabel(currentYear)} estimates`;

    document.getElementById('legend-volume').style.display = compareYear ? 'none' : '';
    document.getElementById('legend-change').style.display = compareYear ? '' : 'none';
    document.getElementById('legend-change-title').textContent = compareYear ? `Change against ${yearLabel(compareYear)}` : '';
}

// --- reloads whichever view is active for the new year(s) ---
function onYearsChanged() {
    updateYearControls();
    if (selectedOrigin) loadOrigin();
    else if (circle) recomputeCircle();
    else if (polygon) recomputePolygon();
    else if (selectedLine) recomputeLine();
}

// =====================================================================
// Map and station search
// =====================================================================

// --- map init with selectable base layers ---
function initMap() {
    const dark = L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_matter/{z}/{x}/{y}{r}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/">CARTO</a>',
        maxZoom: 19,
    });
    const light = L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/">CARTO</a>',
        maxZoom: 19,
    });
    const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
        maxZoom: 19,
    });

    map = L.map('map', { zoomControl: false, layers: [osm] }).setView([54.5, -2.5], 6);
    L.control.layers({ 'Street map': osm, 'Light': light, 'Dark': dark }, {}, { position: 'topright' }).addTo(map);
    L.control.zoom({ position: 'bottomright' }).addTo(map);
    stationLayer = L.layerGroup().addTo(map);
    odLayer = L.layerGroup().addTo(map);
    circleOdLayer = L.layerGroup().addTo(map);
    circleShapeLayer = L.layerGroup().addTo(map);
    polygonOdLayer = L.layerGroup().addTo(map);
    polygonShapeLayer = L.layerGroup().addTo(map);
    lineShapeLayer = L.layerGroup().addTo(map);
    lineOdLayer = L.layerGroup().addTo(map);

    // let the user cut a flyTo short by clicking/dragging, rather than fighting the animation
    map.on('mousedown', () => map.stop());
}

// --- load stations.json and render dots ---
async function loadStations() {
    const resp = await fetch('stations.json');
    stations = await resp.json();

    const listEl = document.getElementById('station-list');
    const entries = Object.entries(stations).sort((a, b) => a[1].n.localeCompare(b[1].n));

    for (const [tlc, s] of entries) {
        tlcByName[s.n] = tlc;
        const opt = document.createElement('option');
        opt.value = s.n;
        listEl.appendChild(opt);

        const marker = L.circleMarker([s.la, s.lo], { ...STATION_STYLE });
        marker.bindTooltip(s.n, { direction: 'top', offset: [0, -4] });
        marker.on('click', () => selectOrigin(tlc));
        marker.addTo(stationLayer);
        stationMarkers[tlc] = marker;
    }
}

// --- origin search box ---
function initSearch() {
    const input = document.getElementById('search');
    input.addEventListener('change', () => {
        const tlc = tlcByName[input.value.trim()];
        if (tlc) selectOrigin(tlc);
    });
    input.addEventListener('keydown', e => {
        if (e.key !== 'Enter') return;
        const val = input.value.trim().toLowerCase();
        const match = Object.entries(tlcByName).find(([n]) => n.toLowerCase().startsWith(val));
        if (match) selectOrigin(match[1]);
    });
}

// --- select origin station and load its OD data ---
async function selectOrigin(tlc) {
    if (!stations[tlc] || placingCircle || placingPolygon) return; // mid-pick for a shape owns the next map click
    if (circle) clearCircle();
    if (polygon) clearPolygon();
    if (selectedLine) clearLine();

    if (selectedOrigin && stationMarkers[selectedOrigin]) {
        stationMarkers[selectedOrigin].setStyle({ ...STATION_STYLE });
    }

    selectedOrigin = tlc;
    destFilter = null;
    displayLimit = 15;
    stationMarkers[tlc].setStyle({ ...ORIGIN_STYLE });
    stationMarkers[tlc].bringToFront();
    document.getElementById('search').value = stations[tlc].n;

    const s = stations[tlc];
    map.flyTo([s.la, s.lo], Math.max(map.getZoom(), 9), { duration: 1.2 }); // gradual pan, not a snap-jump; a click interrupts it

    await loadOrigin();
}

// --- (re)loads the selected origin's pairs for the year(s) on show, keeping the display limit and filter ---
async function loadOrigin() {
    const tlc = selectedOrigin;
    const token = ++originLoadToken;
    setPanelLoading();

    const comparing = compareYear !== null;
    const pairs = await loadPairs(tlc);
    if (token !== originLoadToken) return; // a newer load, or a switch to another mode, superseded this one

    if (!pairs.length) {
        currentPairs = [];
        odLayer.clearLayers();
        setPanelError();
        return;
    }

    currentPairs = pairs;
    originComparing = comparing;
    if (destFilter && !currentPairs.some(([d]) => d === destFilter)) destFilter = null;

    renderOD();
    renderPanel();
    document.getElementById('legend').style.display = '';
    if (destFilter) loadReverseJourneys(destFilter);
}

// --- returns the pairs that should currently be drawn / shown ---
function getVisiblePairs() {
    if (destFilter) return currentPairs.filter(([dest]) => dest === destFilter);
    return topN(currentPairs, displayLimit);
}

function originEdges(pairs) {
    return pairs.map(([dest, j, b]) => [selectedOrigin, dest, j, b]);
}

// --- draw OD lines ---
function renderOD() {
    if (circle || polygon) return; // circle/polygon mode owns the map view while active
    odLayer.clearLayers();
    if (!selectedOrigin) return;
    drawEdges(odLayer, originEdges(getVisiblePairs()), logMaxFor(originEdges(currentPairs.slice(0, 1))));
}

// =====================================================================
// Circle mode — pick a point and a radius to analyse the journeys in
// that area, independent of whichever origin station was selected.
// =====================================================================

// --- suspends station-search mode while circle or line mode is active ---
function deactivateOriginSelection(message = 'Circle mode active') {
    if (selectedOrigin && stationMarkers[selectedOrigin]) {
        stationMarkers[selectedOrigin].setStyle({ ...STATION_STYLE });
    }
    selectedOrigin = null;
    currentPairs = [];
    destFilter = null;
    originLoadToken++; // invalidate any in-flight origin load
    odLayer.clearLayers();
    document.getElementById('legend').style.display = 'none';

    const search = document.getElementById('search');
    search.value = '';
    search.disabled = true;
    search.placeholder = message;
}

// --- hands map/panel control back to station-search mode ---
function reactivateOriginSelection() {
    const search = document.getElementById('search');
    search.disabled = false;
    search.placeholder = 'Search for an origin station…';
    document.getElementById('panel-body').innerHTML = '<p class="text-muted small">Search above or click a station on the map to explore journey patterns.</p>';
}

// --- "Draw circle" button: starts placing a new circle, or cancels if already placing ---
function toggleDrawCircle() {
    if (placingCircle) { cancelPlacing(); return; }
    enterPlacingMode();
}

// --- waits for one map click to set the circle's centre (a fresh circle, or moving an existing one) ---
function enterPlacingMode() {
    if (placingCircle) return; // already waiting on a click; don't stack a second listener
    if (placingPolygon) cancelPlacingPolygon();
    if (polygon) clearPolygon();
    if (selectedLine) clearLine();
    placingCircle = true;
    map.getContainer().style.cursor = 'crosshair';
    map.once('click', onMapPickCenter);

    if (!circle) {
        deactivateOriginSelection();
        document.getElementById('panel-body').innerHTML = '<p class="text-muted small text-center py-2">Click the map to place the circle’s centre…</p>';
        document.getElementById('circle-btn').textContent = 'Click the map…';
        document.getElementById('circle-btn').classList.add('picking');
    } else {
        const moveBtn = document.getElementById('circle-move-btn');
        if (moveBtn) { moveBtn.textContent = 'Click the map…'; moveBtn.classList.add('picking'); moveBtn.disabled = true; }
    }
}

// --- Escape, or re-clicking "Draw circle", backs out of placing mode without side effects ---
function cancelPlacing() {
    if (!placingCircle) return;
    placingCircle = false;
    map.getContainer().style.cursor = '';
    map.off('click', onMapPickCenter);

    if (circle) {
        renderCirclePanel(); // full re-render restores the normal "Move centre" button
    } else {
        document.getElementById('circle-btn').textContent = 'Draw circle';
        document.getElementById('circle-btn').classList.remove('picking');
        reactivateOriginSelection();
    }
}

function onMapPickCenter(e) {
    placingCircle = false;
    map.getContainer().style.cursor = '';
    document.getElementById('circle-btn').classList.remove('picking');

    if (!circle) {
        circle = L.circle(e.latlng, { radius: circleRadiusKm * 1000, color: '#26c6da', weight: 2, fillOpacity: 0.06 }).addTo(circleShapeLayer);
        document.getElementById('circle-btn').style.display = 'none';
        document.getElementById('legend').style.display = '';
    } else {
        circle.setLatLng(e.latlng);
    }
    recomputeCircle();
}

document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    cancelPlacing();
    cancelPlacingPolygon();
});

// --- removes the circle entirely and restores station-search mode ---
function clearCircle() {
    if (!circle) return;
    if (placingCircle) {
        placingCircle = false;
        map.getContainer().style.cursor = '';
        map.off('click', onMapPickCenter); // don't let a stray later click create a fresh circle
    }

    circleShapeLayer.clearLayers();
    circleOdLayer.clearLayers();
    circle = null;
    circleStats = null;
    circleDisplayLimit = 15;
    circleComputeToken++; // invalidate any in-flight recompute

    document.getElementById('circle-btn').style.display = '';
    document.getElementById('circle-btn').textContent = 'Draw circle';
    document.getElementById('circle-btn').classList.remove('picking');
    document.getElementById('legend').style.display = 'none';

    reactivateOriginSelection();
}

// --- sums journeys starting in the circle, and those staying entirely within it ---
async function recomputeCircle() {
    if (!circle) return;
    const token = ++circleComputeToken;
    const editingRadius = document.activeElement && document.activeElement.id === 'circle-radius-input';

    circleOdLayer.clearLayers();
    if (!editingRadius) setCirclePanelLoading();

    const center = circle.getLatLng();
    const radius = circle.getRadius();
    const inCircle = Object.keys(stations).filter(
        tlc => center.distanceTo(L.latLng(stations[tlc].la, stations[tlc].lo)) <= radius
    );

    const stats = await groupStats(inCircle);
    if (token !== circleComputeToken) return; // a newer recompute superseded this one

    circleStats = stats;
    renderCircleOD();
    renderCirclePanel();
    circle.unbindTooltip();
    circle.bindTooltip(shapeTooltipHtml(circleStats, 'circle'), { permanent: true, direction: 'center', className: 'shape-tooltip' });
}

// --- draws only the journeys that stay entirely within the circle, capped to the display limit ---
function renderCircleOD() {
    circleOdLayer.clearLayers();
    if (!circleStats) return;
    drawEdges(circleOdLayer, topN(circleStats.bothEdges, circleDisplayLimit), logMaxFor(circleStats.bothEdges));
}

function setCirclePanelLoading() {
    document.getElementById('panel-body').innerHTML = '<p class="text-muted small text-center py-2">Computing journeys in circle…</p>';
}

// --- detailed stats panel for circle mode ---
function renderCirclePanel() {
    if (!circleStats) return;

    // Don't blow away the radius input (and its focus) while the user is actively editing it
    if (document.activeElement && document.activeElement.id === 'circle-radius-input') {
        refreshGroupStats('circle', circleStats, circleDisplayLimit);
        return;
    }

    document.getElementById('panel-body').innerHTML = `
      ${groupPanelHtml('circle', 'Circle analysis', 'in circle', circleStats, circleDisplayLimit, 'setCircleLimit')}
      <div class="mb-3">
        <label class="text-uppercase text-muted mb-1 d-block" style="font-size:0.7rem;letter-spacing:0.06em" for="circle-radius-input">Radius (km)</label>
        <input id="circle-radius-input" type="number" min="0.5" step="0.5" class="form-control form-control-sm" value="${circleRadiusKm}" />
      </div>
      <div class="d-flex gap-1">
        <button id="circle-move-btn" class="btn btn-sm btn-outline-info flex-fill" onclick="enterPlacingMode()">Move centre</button>
        <button class="btn btn-sm btn-outline-danger px-2" onclick="clearCircle()" title="Clear circle">✕</button>
      </div>
    `;
    refreshGroupStats('circle', circleStats, circleDisplayLimit);
    document.getElementById('circle-radius-input').addEventListener('input', onRadiusInput);
    document.getElementById('circle-limit-slider').addEventListener('input', onCircleLimitSlider);
}

// --- set the "both" routes display limit via button ---
function setCircleLimit(n) {
    if (!circleStats) return;
    circleDisplayLimit = n;
    renderCircleOD();
    renderCirclePanel();
}

// --- slider drives the same display limit ---
function onCircleLimitSlider(e) {
    if (!circleStats) return;
    circleDisplayLimit = readLimitSlider(e, 'circle', circleStats.bothEdges.length);
    renderCircleOD();
    refreshGroupStats('circle', circleStats, circleDisplayLimit);
}

let radiusDebounceTimer = null;
function onRadiusInput(e) {
    const km = parseFloat(e.target.value);
    if (!isFinite(km) || km <= 0) return;
    circleRadiusKm = km;
    clearTimeout(radiusDebounceTimer);
    radiusDebounceTimer = setTimeout(() => {
        if (!circle) return;
        circle.setRadius(circleRadiusKm * 1000);
        recomputeCircle();
    }, 400);
}

// =====================================================================
// Polygon mode — draw an arbitrary shape (not just a circle) and analyse
// the journeys within it, the same way circle mode does.
// =====================================================================

// --- standard ray-casting point-in-polygon test; lat/lng treated as a flat plane, fine at UK scale ---
function pointInPolygon(latlng, vertices) {
    const x = latlng.lng, y = latlng.lat;
    let inside = false;
    for (let i = 0, j = vertices.length - 1; i < vertices.length; j = i++) {
        const xi = vertices[i].lng, yi = vertices[i].lat;
        const xj = vertices[j].lng, yj = vertices[j].lat;
        const intersect = ((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi);
        if (intersect) inside = !inside;
    }
    return inside;
}

// --- "Draw polygon" button: starts placing a new polygon, or cancels if already placing ---
function toggleDrawPolygon() {
    if (placingPolygon) { cancelPlacingPolygon(); return; }
    enterPlacingPolygonMode();
}

// --- waits for map clicks to place vertices; a polygon is always redrawn from scratch, no "move" ---
function enterPlacingPolygonMode() {
    if (placingPolygon) return; // already placing; don't stack listeners
    if (placingCircle) cancelPlacing();
    if (circle) clearCircle();
    if (selectedLine) clearLine();
    if (polygon) clearPolygon();

    placingPolygon = true;
    polygonPoints = [];
    map.doubleClickZoom.disable(); // a finishing double-click shouldn't also zoom the map
    map.getContainer().style.cursor = 'crosshair';
    map.on('click', onMapAddPolygonPoint);
    map.on('dblclick', onMapFinishPolygon);

    deactivateOriginSelection('Polygon mode active');
    document.getElementById('polygon-btn').textContent = 'Click the map…';
    document.getElementById('polygon-btn').classList.add('picking');
    renderPolygonPlacingPanel();
}

// --- Escape, or re-clicking "Draw polygon", backs out of placing mode without side effects ---
function cancelPlacingPolygon() {
    if (!placingPolygon) return;
    placingPolygon = false;
    map.getContainer().style.cursor = '';
    map.doubleClickZoom.enable();
    map.off('click', onMapAddPolygonPoint);
    map.off('dblclick', onMapFinishPolygon);
    polygonPoints = [];
    polygonShapeLayer.clearLayers();

    document.getElementById('polygon-btn').textContent = 'Draw polygon';
    document.getElementById('polygon-btn').classList.remove('picking');
    reactivateOriginSelection();
}

function onMapAddPolygonPoint(e) {
    polygonPoints.push(e.latlng);
    renderPolygonPreview();
    renderPolygonPlacingPanel();
}

// --- a double-click's own two "click" events already added two near-duplicate points; drop the second ---
function onMapFinishPolygon() {
    if (polygonPoints.length >= 4) polygonPoints.pop();
    if (polygonPoints.length < 3) { renderPolygonPreview(); renderPolygonPlacingPanel(); return; }
    finishPolygon();
}

// --- draws the vertices placed so far, plus the edges joining them, while still placing ---
function renderPolygonPreview() {
    polygonShapeLayer.clearLayers();
    for (const pt of polygonPoints) {
        L.circleMarker(pt, { radius: 4, color: '#ab47bc', weight: 1.5, fillColor: '#ab47bc', fillOpacity: 0.9 }).addTo(polygonShapeLayer);
    }
    if (polygonPoints.length > 1) {
        L.polyline(polygonPoints, { color: '#ab47bc', weight: 2, dashArray: '4,4' }).addTo(polygonShapeLayer);
    }
}

// --- placing-mode panel: point count, and Finish/Cancel controls ---
function renderPolygonPlacingPanel() {
    const n = polygonPoints.length;
    document.getElementById('panel-body').innerHTML = `
      <p class="text-muted small text-center py-2">
        Click the map to add points (${n} placed).${n >= 3 ? ' Double-click, or Finish, to close the shape.' : ' At least 3 needed.'}
      </p>
      <div class="d-flex gap-1">
        <button class="btn btn-sm btn-info flex-fill" ${n < 3 ? 'disabled' : ''} onclick="finishPolygon()">Finish polygon</button>
        <button class="btn btn-sm btn-outline-danger flex-fill" onclick="cancelPlacingPolygon()">Cancel</button>
      </div>
    `;
}

// --- closes the shape and switches from placing mode to an active polygon ---
function finishPolygon() {
    if (polygonPoints.length < 3) return;
    placingPolygon = false;
    map.getContainer().style.cursor = '';
    map.doubleClickZoom.enable();
    map.off('click', onMapAddPolygonPoint);
    map.off('dblclick', onMapFinishPolygon);

    polygonShapeLayer.clearLayers();
    polygon = L.polygon(polygonPoints, { color: '#ab47bc', weight: 2, fillOpacity: 0.08 }).addTo(polygonShapeLayer);
    polygonPoints = [];

    document.getElementById('polygon-btn').style.display = 'none';
    document.getElementById('polygon-btn').classList.remove('picking');
    document.getElementById('legend').style.display = '';

    recomputePolygon();
}

// --- removes the polygon entirely and restores station-search mode ---
function clearPolygon() {
    if (!polygon) return;
    polygonShapeLayer.clearLayers();
    polygonOdLayer.clearLayers();
    polygon = null;
    polygonStats = null;
    polygonDisplayLimit = 15;
    polygonComputeToken++; // invalidate any in-flight recompute

    document.getElementById('polygon-btn').style.display = '';
    document.getElementById('polygon-btn').textContent = 'Draw polygon';
    document.getElementById('polygon-btn').classList.remove('picking');
    document.getElementById('legend').style.display = 'none';

    reactivateOriginSelection();
}

// --- sums journeys starting in the polygon, and those staying entirely within it ---
async function recomputePolygon() {
    if (!polygon) return;
    const token = ++polygonComputeToken;

    polygonOdLayer.clearLayers();
    setPolygonPanelLoading();

    const vertices = polygon.getLatLngs()[0]; // outer ring
    const inPolygon = Object.keys(stations).filter(
        tlc => pointInPolygon(L.latLng(stations[tlc].la, stations[tlc].lo), vertices)
    );

    const stats = await groupStats(inPolygon);
    if (token !== polygonComputeToken) return; // a newer recompute superseded this one

    polygonStats = stats;
    renderPolygonOD();
    renderPolygonPanel();
    polygon.unbindTooltip();
    polygon.bindTooltip(shapeTooltipHtml(polygonStats, 'polygon'), { permanent: true, direction: 'center', className: 'shape-tooltip' });
}

// --- draws only the journeys that stay entirely within the polygon, capped to the display limit ---
function renderPolygonOD() {
    polygonOdLayer.clearLayers();
    if (!polygonStats) return;
    drawEdges(polygonOdLayer, topN(polygonStats.bothEdges, polygonDisplayLimit), logMaxFor(polygonStats.bothEdges));
}

function setPolygonPanelLoading() {
    document.getElementById('panel-body').innerHTML = '<p class="text-muted small text-center py-2">Computing journeys in polygon…</p>';
}

// --- detailed stats panel for polygon mode ---
function renderPolygonPanel() {
    if (!polygonStats) return;

    document.getElementById('panel-body').innerHTML = `
      ${groupPanelHtml('polygon', 'Polygon analysis', 'in polygon', polygonStats, polygonDisplayLimit, 'setPolygonLimit')}
      <div class="d-flex gap-1">
        <button id="polygon-redraw-btn" class="btn btn-sm btn-outline-info flex-fill" onclick="enterPlacingPolygonMode()">Redraw</button>
        <button class="btn btn-sm btn-outline-danger px-2" onclick="clearPolygon()" title="Clear polygon">✕</button>
      </div>
    `;
    refreshGroupStats('polygon', polygonStats, polygonDisplayLimit);
    document.getElementById('polygon-limit-slider').addEventListener('input', onPolygonLimitSlider);
}

// --- set the "both" routes display limit via button ---
function setPolygonLimit(n) {
    if (!polygonStats) return;
    polygonDisplayLimit = n;
    renderPolygonOD();
    renderPolygonPanel();
}

// --- slider drives the same display limit ---
function onPolygonLimitSlider(e) {
    if (!polygonStats) return;
    polygonDisplayLimit = readLimitSlider(e, 'polygon', polygonStats.bothEdges.length);
    renderPolygonOD();
    refreshGroupStats('polygon', polygonStats, polygonDisplayLimit);
}

// =====================================================================
// Line mode — pick a named line to see journey stats for its stations,
// independent of whichever origin station or circle was active.
// =====================================================================

// --- load lines.json and populate the line search datalist ---
async function loadLines() {
    try {
        const resp = await fetch('lines.json');
        if (!resp.ok) return;
        lines = await resp.json();
    } catch {
        return; // no lines.json (older build, or none configured) — feature just stays unused
    }

    const listEl = document.getElementById('line-list');
    for (const name of Object.keys(lines).sort()) {
        const opt = document.createElement('option');
        opt.value = name;
        listEl.appendChild(opt);
    }
}

// --- line search box ---
function initLineSearch() {
    const input = document.getElementById('line-search');
    input.addEventListener('change', () => {
        const name = input.value.trim();
        if (lines[name]) selectLine(name);
    });
    input.addEventListener('keydown', e => {
        if (e.key !== 'Enter') return;
        const val = input.value.trim().toLowerCase();
        const match = Object.keys(lines).find(n => n.toLowerCase().startsWith(val));
        if (match) selectLine(match);
    });
}

// --- select a named line and load journey stats for its stations ---
async function selectLine(name) {
    if (!lines[name] || placingCircle || placingPolygon) return;
    if (circle) clearCircle();
    if (polygon) clearPolygon();
    if (selectedLine) clearLine();

    deactivateOriginSelection('Line mode active');
    selectedLine = name;
    lineDisplayLimit = 15;
    document.getElementById('line-search').value = name;

    const tlcs = lines[name].filter(tlc => stations[tlc]);
    const coords = tlcs.map(tlc => [stations[tlc].la, stations[tlc].lo]);

    for (const tlc of tlcs) {
        stationMarkers[tlc].setStyle({ ...LINE_STATION_STYLE });
        stationMarkers[tlc].bringToFront();
    }
    L.polyline(coords, { color: '#66bb6a', weight: 3, opacity: 0.6 }).addTo(lineShapeLayer);

    if (coords.length) {
        map.flyToBounds(L.latLngBounds(coords), { padding: [50, 50], duration: 1.2 });
    }

    document.getElementById('legend').style.display = '';
    await recomputeLine();
}

// --- sums journeys starting on the line, and those staying entirely on it ---
async function recomputeLine() {
    if (!selectedLine) return;
    const token = ++lineComputeToken;

    lineOdLayer.clearLayers();
    setLinePanelLoading();

    const stats = await groupStats(lines[selectedLine].filter(tlc => stations[tlc]));
    if (token !== lineComputeToken) return; // a newer recompute superseded this one

    lineStatsData = stats;
    renderLineOD();
    renderLinePanel();
}

// --- draws only the journeys that stay entirely on the line, capped to the display limit ---
function renderLineOD() {
    lineOdLayer.clearLayers();
    if (!lineStatsData) return;
    drawEdges(lineOdLayer, topN(lineStatsData.bothEdges, lineDisplayLimit), logMaxFor(lineStatsData.bothEdges));
}

function setLinePanelLoading() {
    document.getElementById('panel-body').innerHTML = '<p class="text-muted small text-center py-2">Computing journeys on line…</p>';
}

// --- detailed stats panel for line mode ---
function renderLinePanel() {
    if (!lineStatsData) return;

    document.getElementById('panel-body').innerHTML = `
      ${groupPanelHtml('line', selectedLine, 'on line', lineStatsData, lineDisplayLimit, 'setLineLimit')}
      <button class="btn btn-sm btn-outline-danger w-100" onclick="clearLine()">Clear line</button>
    `;
    refreshGroupStats('line', lineStatsData, lineDisplayLimit);
    document.getElementById('line-limit-slider').addEventListener('input', onLineLimitSlider);
}

// --- set the "both" routes display limit via button ---
function setLineLimit(n) {
    if (!lineStatsData) return;
    lineDisplayLimit = n;
    renderLineOD();
    renderLinePanel();
}

// --- slider drives the same display limit ---
function onLineLimitSlider(e) {
    if (!lineStatsData) return;
    lineDisplayLimit = readLimitSlider(e, 'line', lineStatsData.bothEdges.length);
    renderLineOD();
    refreshGroupStats('line', lineStatsData, lineDisplayLimit);
}

// --- removes the line entirely and restores station-search mode ---
function clearLine() {
    if (!selectedLine) return;

    for (const tlc of lines[selectedLine]) {
        if (stationMarkers[tlc]) stationMarkers[tlc].setStyle({ ...STATION_STYLE });
    }
    lineShapeLayer.clearLayers();
    lineOdLayer.clearLayers();
    selectedLine = null;
    lineStatsData = null;
    lineDisplayLimit = 15;
    lineComputeToken++; // invalidate any in-flight recompute

    document.getElementById('line-search').value = '';
    document.getElementById('legend').style.display = 'none';

    reactivateOriginSelection();
}

// =====================================================================
// Station panel
// =====================================================================

// --- panel state helpers ---
function setPanelLoading() {
    document.getElementById('panel-body').innerHTML = '<p class="text-muted small text-center py-2">Loading…</p>';
}

function setPanelError() {
    const which = compareYear ? `${yearLabel(currentYear)} or ${yearLabel(compareYear)}` : yearLabel(currentYear);
    document.getElementById('panel-body').innerHTML = `<p class="text-muted small">No OD data found for this station in ${which}.</p>`;
}

// --- full panel render ---
function renderPanel() {
    if (circle || polygon) return; // circle/polygon mode owns the panel while active
    const s = stations[selectedOrigin];
    const totalDests = currentPairs.length;
    const visible = getVisiblePairs();

    // Destination datalist options (all pairs for this origin)
    const destOptions = currentPairs.map(([dest]) => {
        const name = stations[dest]?.n ?? dest;
        return `<option value="${name}">`;
    }).join('');

    // Top list: show up to 10 from visible, or the filtered single entry
    const listPairs = visible.slice(0, destFilter ? visible.length : 10);
    const topItems = listPairs.length
        ? listPairs.map(([dest, j, b]) => {
            const name = stations[dest]?.n ?? dest;
            return `<div class="top-item" onclick="flyToStation('${dest}')">
              <span class="dest-name">${name}</span>
              <span class="journey-count">${journeysHtml(j, b)}</span>
            </div>`;
          }).join('')
        : '<p class="text-muted small mt-1">No matching destination.</p>';

    const destFilterName = destFilter ? (stations[destFilter]?.n ?? destFilter) : '';

    document.getElementById('panel-body').innerHTML = `
      <div class="origin-name">${s.n}</div>

      <div class="mb-3">
        <div class="stat-row">
          <span class="stat-label">Origin code</span>
          <span class="stat-value mono">${selectedOrigin}</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">Total destinations</span>
          <span class="stat-value">${fmt(totalDests)}</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">Total journeys (all)</span>
          <span class="stat-value">${journeysHtml(...totals(currentPairs, 1, originComparing))}</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">Destinations shown</span>
          <span class="stat-value" id="dest-count"></span>
        </div>
        <div class="stat-row">
          <span class="stat-label">Journeys shown</span>
          <span class="stat-value" id="journey-total"></span>
        </div>
      </div>

      ${limitControlsHtml('origin', 'Destinations shown', destFilter ? null : displayLimit, totalDests, 'setLimit')}

      <div class="mb-3">
        <label for="dest-search" class="text-uppercase text-muted mb-1 d-block" style="font-size:0.7rem;letter-spacing:0.06em">Filter to destination</label>
        <div class="d-flex gap-2 align-items-center mb-1">
          <input id="dest-search" class="form-control form-control-sm flex-fill${destFilter ? ' border-warning' : ''}" type="text"
            list="dest-list-options" placeholder="Any destination…" autocomplete="off"
            value="${destFilterName}" />
          ${destFilter ? `<button class="btn btn-sm btn-outline-danger px-2" onclick="clearDestFilter()" title="Clear filter">✕</button>` : ''}
        </div>
        <datalist id="dest-list-options">${destOptions}</datalist>
        ${destFilter ? destFilterHtml(s, visible[0]) : ''}
      </div>

      <div class="text-uppercase text-muted mb-1" style="font-size:0.7rem;letter-spacing:0.06em">Top destinations</div>
      <div id="top-list">${topItems}</div>
    `;

    refreshStats();
    document.getElementById('origin-limit-slider').addEventListener('input', onLimitSlider);
    document.getElementById('dest-search').addEventListener('change', onDestFilterChange);
}

// --- both directions between the origin and the filtered destination ---
function destFilterHtml(s, outbound) {
    const rank = currentPairs.findIndex(([d]) => d === destFilter) + 1;
    const originShort = s.n.split(' ')[0];
    const destShort = (stations[destFilter]?.n ?? destFilter).split(' ')[0];
    const outboundHtml = outbound ? journeysHtml(outbound[1], outbound[2]) : '—';
    const inboundHtml = reverseJourneys ? journeysHtml(...reverseJourneys) : '…';

    return `
        <div class="rounded p-2 mt-1" style="background:rgba(0,0,0,0.25)">
          <div class="stat-row"><span class="stat-label">Destination code</span><span class="stat-value mono">${destFilter}</span></div>
          <div class="stat-row"><span class="stat-label">Rank from ${originShort}</span><span class="stat-value">#${fmt(rank)}</span></div>
          <div class="stat-row"><span class="stat-label">${originShort} → ${destShort}</span><span class="stat-value">${outboundHtml}</span></div>
          <div class="stat-row"><span class="stat-label">${destShort} → ${originShort}</span><span class="stat-value">${inboundHtml}</span></div>
        </div>`;
}

// --- set display limit via button ---
function setLimit(n) {
    if (!selectedOrigin) return;
    destFilter = null;
    displayLimit = n;
    renderOD();
    renderPanel();
}

// --- slider drives display limit ---
function onLimitSlider(e) {
    displayLimit = readLimitSlider(e, 'origin', currentPairs.length);
    renderOD();
    refreshStats();
}

// --- lightweight stat refresh without full panel re-render ---
function refreshStats() {
    const visible = getVisiblePairs();
    setHtml('dest-count', fmt(visible.length));
    setHtml('journey-total', journeysHtml(...totals(visible, 1, originComparing)));
}

// --- destination filter ---
async function onDestFilterChange(e) {
    const val = e.target.value.trim();
    if (!val) { clearDestFilter(); return; }
    const tlc = tlcByName[val];
    if (!tlc || !currentPairs.find(([d]) => d === tlc)) return;
    destFilter = tlc;
    renderOD();
    await loadReverseJourneys(tlc);
}

// --- renders straight away with "…" for the reverse count, then fills it in once the destination's file loads ---
async function loadReverseJourneys(destTlc) {
    const origin = selectedOrigin;
    reverseJourneys = null;
    renderPanel();

    const pair = (await loadPairs(destTlc)).find(([d]) => d === origin);
    if (destFilter !== destTlc || selectedOrigin !== origin) return; // the user moved on in the meantime

    reverseJourneys = pair ? [pair[1], pair[2]] : [0, compareYear ? 0 : null];
    renderPanel();
}

function clearDestFilter() {
    destFilter = null;
    renderOD();
    renderPanel();
}

// --- fly to a destination station (called from top-list onclick) ---
function flyToStation(tlc) {
    const s = stations[tlc];
    if (!s) return;
    map.flyTo([s.la, s.lo], Math.max(map.getZoom(), 9), { duration: 0.8 });
    if (stationMarkers[tlc]) stationMarkers[tlc].openTooltip();
}

// --- boot ---
async function init() {
    initMap();
    await loadStations();
    if (!(await loadYears())) {
        document.getElementById('panel-body').innerHTML = '<p class="text-muted small">No journey data found. Run the build script to generate it.</p>';
        return;
    }
    await loadLines();
    initSearch();
    initLineSearch();
    await selectOrigin('KGX');
}

document.addEventListener('DOMContentLoaded', init);

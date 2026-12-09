// How often the dashboard re-fetches status.json (in milliseconds)
const REFRESH_MS = 60000;
// True until the first successful render; used to play the gauge intro animation once
let firstRender = true;

// Directory containing external SVG icon files
const ICON_DIR = 'assets';
// In-memory cache of loaded SVG strings keyed by icon name
const svgCache = {};

// Fetch an SVG icon from ICON_DIR/<name>.svg and cache its markup
async function fetchIcon(name) {
    const key = name || 'box';
    if (svgCache[key]) return svgCache[key];
    try {
        const res = await fetch(`${ICON_DIR}/${key}.svg`);
        if (!res.ok) throw new Error(res.status);
        svgCache[key] = (await res.text()).trim();
    } catch {
        // Fall back to the "box" icon if the requested file fails to load
        if (key !== 'box') return fetchIcon('box');
        svgCache[key] = '';
    }
    return svgCache[key];
}

// Preload unique icon names in parallel before rendering
async function preloadIcons(names) {
    await Promise.all([...new Set(names)].map(fetchIcon));
}

// Synchronous helper returning cached SVG markup for a given icon name
const ico = n => svgCache[n] || svgCache.box || '';
const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// Pick an icon name based on a service / container name (and image name).
// Matching is a case-insensitive regex test, first match wins.
function iconFor(name) {
    const n = (name || '').toLowerCase();
    if (/pi-?hole|adguard|dns|unbound|bind/.test(n)) return 'dns';
    if (/vpn|wireguard|tailscale|ssh|firewall/.test(n)) return 'shield';
    if (/nginx|caddy|traefik|proxy|web|http/.test(n)) return 'globe';
    if (/home|assistant|hass|zigbee|mqtt/.test(n)) return 'home';
    if (/plex|jellyfin|emby|media|sonarr|radarr/.test(n)) return 'play';
    if (/sql|postgres|maria|redis|mongo|db/.test(n)) return 'db';
    if (/vault|auth|ssl|cert/.test(n)) return 'lock';
    return 'box';
}

// Map a usage percentage to a threshold colour:
// >= 90 red, >= 75 orange, >= 55 yellow, otherwise green.
const level = p => p >= 90 ? '#cc241d' : p >= 75 ? '#d65d0e' : p >= 55 ? '#d79921' : '#689d6a';

// Format a number of seconds as "Xd Yh Zm".
function fmtUptime(sec) {
    const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
    return `${d}d ${h}h ${m}m`;
}

// Render a line chart (sparkline) as an inline SVG string.
// @param {number[]} vals     Data points (needs at least 2, otherwise returns '')
// @param {number|null} minVal Fixed lower bound of the Y axis, or null to use the data minimum
// @param {number|null} maxVal Fixed upper bound of the Y axis, or null to use the data maximum
// @param {string} color      Stroke / dot colour
// @param {string} id         Currently unused; reserved for unique element ids
function sparkline(vals, minVal, maxVal, color, id) {
    if (!vals || vals.length < 2) return '';
    const w = 220, h = 36, pad = 2;
    const lo = minVal !== null ? minVal : Math.min(...vals);
    const hi = maxVal !== null ? maxVal : Math.max(...vals);
    // "|| 1" prevents division by zero when all values are equal
    const span = (hi - lo) || 1;
    // Convert values to SVG coordinates (Y axis is inverted in SVG)
    const pts = vals.map((v, i) => {
        const x = pad + (i / (vals.length - 1)) * (w - pad * 2);
        const y = h - pad - ((v - lo) / span) * (h - pad * 2);
        return [x.toFixed(1), y.toFixed(1)];
    });
    const line = pts.map(p => p.join(',')).join(' ');
    // Closed polygon used for the area under the line
    const area = `${pad},${h} ${line} ${w - pad},${h}`;
    return `
        <svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
            <polyline fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" points="${line}"/>
            <circle cx="${pts[pts.length-1][0]}" cy="${pts[pts.length-1][1]}" r="2.5" fill="${color}"/>
        </svg>`
}

// Render a circular gauge as HTML/SVG.
// The arc length is controlled with stroke-dasharray / stroke-dashoffset
// on a circle of radius r (circumference c = 2*PI*r).
// @param {number} pct    Fill percentage (clamped to 0-100)
// @param {string} label  Text shown in the centre of the gauge
function gauge(pct, label) {
    const r = 34, c = 2 * Math.PI * r;
    const p = Math.max(0, Math.min(100, pct));
    // Offset = the part of the circle that stays "empty"
    const off = c * (1 - p / 100);
    const col = level(p);
    return `
        <div class="gauge-txt">
            <svg class="gauge" viewBox="0 0 80 80" style="--c:${c.toFixed(1)}">
                <circle class="track" cx="40" cy="40" r="${r}"/>
                <circle class="bar" cx="40" cy="40" r="${r}" stroke="${col}" style="color:${col}"
                        stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}"/>
            </svg>
            <span>${label}</span>
        </div>`;
}

// Fetch /data/status.json and re-render every section of the page.
// A timestamp query string defeats browser/proxy caching.
// On any error the header shows "NO DATA" instead of breaking the page.
async function refresh() {
    try {
        const res = await fetch('/data/status.json?t=' + Date.now());
        const d = await res.json();
        const s = d.system;
        const hist = d.history || [];

        // Ensure all icons used by cards, services and containers are cached before rendering
        await preloadIcons([
            'chip', 'cpu', 'clock', 'temp', 'disk', 'net', 'box',
            ...(d.services || []).map(x => iconFor(x.name)),
            ...(d.containers || []).map(c => iconFor(c.name + ' ' + c.image)),
        ]);

        document.getElementById('meta').textContent = `Host: ${d.host} | Updated: ${d.updated_at}`;

	// Server time from date header
	const now = new Date(res.headers.get('Date') || Date.now()).getTime() / 1000;
	const stale = now - d.ts > 180;   // brak świeżych danych od 3 minut

	const allOk = d.services.every(x => x.ok)
    	    && d.containers.length > 0
    	    && d.containers.every(c => c.state === 'running');
	const badge = document.getElementById('overall');
	badge.textContent = stale ? 'STALE' : allOk ? 'ONLINE' : 'DEGRADED';
	badge.className = 'badge ' + (allOk && !stale ? 'up' : 'down');

        const diskPct = s.disk_total_gb ? Math.round(s.disk_used_gb / s.disk_total_gb * 100) : 0;
        // Temperature gauge scale: 25 °C = 0%, 85 °C = 100%
        const tempPct = s.temp_c != null ? (s.temp_c - 25) / 60 * 100 : 0;

        // Optional fields from the extended .py collector script
        // (if they are missing, they are simply not shown)
        const extra = [];
        if (s.cpu_freq_mhz != null) extra.push(`<span>freq <b>${s.cpu_freq_mhz} MHz</b></span>`);
        const grid = document.getElementById('sys-grid');
        grid.className = 'grid' + (firstRender ? ' first' : '');
        grid.innerHTML = `
            <div class="card" style="--accent:${level(s.ram_pct)}">
                <div class="card-top">${ico('chip')}<span class="muted">Memory (RAM)</span></div>
                <div class="gauge-wrap">
                    ${gauge(s.ram_pct, s.ram_pct + '%')}
                    <div class="gauge-info">
                        <div class="val">${s.ram_used_mb} / ${s.ram_total_mb} MB</div>
                        <div class="muted">used</div>
                        ${s.swap_pct != null ? `<div class="muted">swap ${s.swap_pct}%</div>` : ''}
                    </div>
                </div>
                ${sparkline(hist.map(p => p.ram), 0, 100, level(s.ram_pct), 'ram')}
            </div>

            <div class="card" style="--accent:#458588">
                <div class="card-top">${ico('cpu')}<span class="muted">CPU Load (1m / 5m / 15m)</span></div>
                <div class="val">${s.load}</div>
                <div class="stat-line"><span>${ico('clock').replace('<svg', '<svg style="width:13px;height:13px;vertical-align:-2px;stroke:currentColor"')} <b>${fmtUptime(s.uptime_sec)}</b></span>${extra.join('')}</div>
                ${sparkline(hist.map(p => p.load), 0, null, '#458588', 'cpu')}
            </div>

            <div class="card" style="--accent:${s.temp_c != null ? level(tempPct) : '#a89984'}">
                <div class="card-top">${ico('temp')}<span class="muted">SoC Temperature</span></div>
                <div class="gauge-wrap">
                    ${gauge(tempPct, (s.temp_c ?? 'N/A') + '°')}
                    <div class="gauge-info"><div class="val">${s.temp_c ?? 'N/A'} °C</div><div class="muted">Orange Pi Thermal</div></div>
                </div>
                ${sparkline(hist.map(p => p.temp), 25, 85, '#d65d0e', 'temp')}
            </div>

            <div class="card" style="--accent:${level(diskPct)}">
                <div class="card-top">${ico('disk')}<span class="muted">Root Disk (/)</span></div>
                <div class="gauge-wrap">
                    ${gauge(diskPct, diskPct + '%')}
                    <div class="gauge-info"><div class="val">${s.disk_used_gb} / ${s.disk_total_gb} GB</div><div class="muted">SD Card Storage</div></div>
                </div>
            </div>

            <div class="card">
                <div class="card-top">${ico('net')}<span class="muted">Network I/O</span></div>
                <div class="val">↓ ${s.net_rx_kbps ?? 0} kB/s</div>
                <div class="stat-line"><span>↑ <b>${s.net_tx_kbps ?? 0} kB/s</b></span></div>
            </div>
        `;

        // Services: one row each with a latency bar (scale: 0-500 ms) and an OK/DOWN badge.
        // Bar colour: > 300 ms orange, > 120 ms yellow, otherwise green; grey when unreachable.
        document.getElementById('svc-list').innerHTML = d.services.map(x => {
            const ms = x.ms;
            const w = ms !== null ? Math.min(100, ms / 500 * 100) : 0;
            const lc = ms === null ? '#504945' : ms > 300 ? '#d65d0e' : ms > 120 ? '#d79921' : '#689d6a';
            return `
            <div class="row ${x.ok ? '' : 'bad'}">
                <div class="l">${ico(iconFor(x.name))}<div><strong>${esc(x.name)}</strong> <span class="muted">(${esc(x.code)})</span></div></div>
                <div class="r">
                    <div class="lat"><i style="width:${w}%;background:${lc}"></i></div>
                    <span class="muted" style="min-width:52px;text-align:right">${ms !== null ? ms + ' ms' : '-'}</span>
                    <span class="badge ${x.ok ? 'up' : 'down'}">${x.ok ? 'OK' : 'DOWN'}</span>
                </div>
            </div>`;
        }).join('');

        // Docker containers: any state other than "running" is shown as bad (red)
        document.getElementById('cnt-list').innerHTML = d.containers.map(c => {
            const run = c.state === 'running';
            return `
            <div class="cnt ${run ? 'running' : 'bad'}">
                ${ico(iconFor(c.name + ' ' + c.image))}
                <div class="nm"><strong>${esc(c.name)}</strong><span class="muted">${esc(c.image)}</span><span class="muted">${esc(c.status)}</span></div>
                <span class="dot"></span>
            </div>`;
        }).join('');

        // Render top 5 processes by RAM usage (the list itself is prepared by the collector script)
        document.getElementById('proc-list').innerHTML = (d.processes || []).map(p => `
            <div class="row">
                <div class="l"><strong>${esc(p.name)}</strong></div>
                <div class="r">
                    <span class="muted">CPU ${p.cpu_pct}%</span>
                    <span class="muted" style="min-width:70px;text-align:right">${p.rss_mb} MB</span>
                    <span class="badge up">${p.mem_pct}%</span>
                </div>
            </div>
        `).join('');

        firstRender = false;
    } catch (err) {
        // Network error, invalid JSON or missing fields: show a clear "no data" state
        document.getElementById('meta').textContent = 'Error loading /data/status.json';
        document.getElementById('overall').textContent = 'NO DATA';
        document.getElementById('overall').className = 'badge down';
    }
    startBar();
}

// Restart the thin countdown bar in the footer. It resets to 0% without a
// transition, then (after two animation frames, so the reset is applied)
// animates linearly to 100% over REFRESH_MS.
function startBar() {
    const f = document.getElementById('barfill');
    f.style.transition = 'none'; f.style.width = '0';
    requestAnimationFrame(() => requestAnimationFrame(() => {
        f.style.transition = `width ${REFRESH_MS}ms linear`; f.style.width = '100%';
    }));
}

// Load section and base icons first, inject placeholders, then start polling
async function init() {
    const placeholders = [...document.querySelectorAll('[data-i]')];
    await preloadIcons(['chip', 'cpu', 'clock', 'temp', 'disk', 'net', 'box', ...placeholders.map(e => e.dataset.i)]);
    placeholders.forEach(e => { e.outerHTML = ico(e.dataset.i); });
    refresh();
    setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
}

init();

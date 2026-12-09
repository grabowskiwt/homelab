// How often the dashboard re-fetches status.json (in milliseconds)
const REFRESH_MS = 60000;
// True until the first successful render; used to play the gauge intro animation once
let firstRender = true;

// Icon paths (stroke-based, Feather/Lucide style). Each value is the inner SVG markup
// for a 24x24 viewBox. Add a new key here to make a new icon available to ico().
const P = {
    chip:   '<rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>',
    cpu:    '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
    temp:   '<path d="M14 14.8V4a2 2 0 0 0-4 0v10.8a4 4 0 1 0 4 0z"/>',
    disk:   '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
    globe:  '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
    box:    '<path d="M21 8l-9-5-9 5v8l9 5 9-5z"/><path d="M3 8l9 5 9-5M12 13v8"/>',
    net:    '<path d="M12 19V5M5 12l7-7 7 7"/>',
    clock:  '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    shield: '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/>',
    home:   '<path d="M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
    play:   '<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3zM8 21h8"/>',
    db:     '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/>',
    dns:    '<rect x="3" y="4" width="18" height="6" rx="1"/><rect x="3" y="14" width="18" height="6" rx="1"/><path d="M7 7h.01M7 17h.01"/>',
    lock:   '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'
};

// Build a complete <svg> element string for the icon with the given name.
// Falls back to the "box" icon when the name is unknown.
const ico = n => `<svg viewBox="0 0 24 24" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${P[n] || P.box}</svg>`;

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

        document.getElementById('meta').textContent = `Host: ${d.host} | Updated: ${d.updated_at}`;

        // Overall state: every service must be OK and every container running
        const allOk = d.services.every(x => x.ok) && d.containers.every(c => c.state === 'running');
        const badge = document.getElementById('overall');
        badge.textContent = allOk ? 'ONLINE' : 'DEGRADED';
        badge.className = 'badge ' + (allOk ? 'up' : 'down');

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
                <div class="l">${ico(iconFor(x.name))}<div><strong>${x.name}</strong> <span class="muted">(${x.code})</span></div></div>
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
                <div class="nm"><strong>${c.name}</strong><span class="muted">${c.image}</span><span class="muted">${c.status}</span></div>
                <span class="dot"></span>
            </div>`;
        }).join('');

        // Render top 5 processes by RAM usage (the list itself is prepared by the collector script)
        document.getElementById('proc-list').innerHTML = (d.processes || []).map(p => `
            <div class="row">
                <div class="l"><strong>${p.name}</strong></div>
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

// Section header icons: replace every placeholder <span data-i="name"> with its SVG
document.querySelectorAll('[data-i]').forEach(e => e.outerHTML = ico(e.dataset.i));

// Initial load, then poll on a fixed interval
refresh();
setInterval(refresh, REFRESH_MS);

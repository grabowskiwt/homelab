#!/usr/bin/env python3
# Lightweight system, Docker, and latency collector for Orange Pi homelab.

# Overview
# --------
# This script is meant to be run periodically (e.g. from cron every minute).
# On each run it:

# 1. Reads system metrics (load, uptime, RAM, swap, SoC temperature, CPU
#    frequency, disk usage, network throughput, top processes).
# 2. Lists Docker containers (running and stopped).
# 3. Measures the latency of the endpoints defined in CHECKS.
# 4. Appends a small sample to a rolling history (used for sparklines).
# 5. Writes everything to a single JSON file that the dashboard
#    (index.html) fetches as /data/status.json.

# Output
# ------
# The JSON file is stored in /dev/shm (RAM) so the SD card is not worn out by
# frequent writes. It is therefore lost on reboot, which is fine: it is
# re-created on the next run.

# Configuration
# -------------
# Optional environment variables (can be placed in a ../.env file next to this
# script's parent directory):

#     CALDAV_URL   URL of the CalDAV service to probe
#     WEBDAV_URL   URL of the WebDAV service to probe

# Dependencies: Python 3 standard library only, plus the `ps` and `docker`
# command-line tools.

import json
import os
import shutil
import socket
import subprocess
import time
import urllib.error
import urllib.request
from datetime import UTC, datetime

# Store output in RAM (/dev/shm) to avoid SD card wear
OUT_DIR = "/dev/shm/homelab-status"
OUT_FILE = os.path.join(OUT_DIR, "status.json")
MAX_POINTS = 60  # Keep last 60 samples (1 hour at 1-minute cron interval)

# Store previous network byte counters in RAM to compute kB/s delta
NET_STATE = os.path.join(OUT_DIR, "net.state")


def load_env(path):
    """Load simple KEY=VALUE pairs from a .env file into os.environ.

    - Missing files are silently ignored.
    - Blank lines and lines starting with '#' are skipped.
    - Surrounding single/double quotes around values are stripped.
    - Variables that are already set in the real environment win
      (setdefault does not overwrite them).
    """
    if not os.path.exists(path):
        return
    with open(path) as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"\''))


# Load the .env file located one directory above this script
load_env(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".env"))

# Endpoints to monitor for latency.
# Supported check types:
#   "tcp"  - opens a TCP connection to host:port
#   "http" - sends an HTTP HEAD request to url
CHECKS = [
    {"name": "Cloudflare DNS", "type": "tcp", "host": "1.1.1.1", "port": 53},
    {"name": "Radicale CalDAV", "type": "http", "url": os.getenv("CALDAV_URL", "https://cal.example.com")},
    {"name": "Dufs WebDAV", "type": "http", "url": os.getenv("WEBDAV_URL", "https://files.example.com")},
]

# Calculate RX and TX network speed in kB/s from /proc/net/dev.

# The kernel only exposes cumulative byte counters, so the speed is the
# difference between the current counters and the ones saved by the
# previous run (NET_STATE), divided by the elapsed time.

# Returns:
# (rx_kbps, tx_kbps) as floats, or (None, None) when no valid previous
# sample exists (first run, counter reset after reboot, or the previous
# sample is older than 5 minutes).
def get_net_speed():
    rx_bytes = tx_bytes = 0
    with open("/proc/net/dev") as f:
        # The first two lines of /proc/net/dev are column headers
        for line in f.readlines()[2:]:
            iface, data = line.split(":", 1)
            iface = iface.strip()
            # Skip loopback and virtual Docker/VPN interfaces
            if iface == "lo" or iface.startswith(("veth", "br-", "docker", "tailscale")):
                continue
            cols = data.split()
            # Column 0 = received bytes, column 8 = transmitted bytes
            rx_bytes += int(cols[0])
            tx_bytes += int(cols[8])

    now = time.time()
    rx_kbps = tx_kbps = None

    if os.path.exists(NET_STATE):
        try:
            with open(NET_STATE) as f:
                prev_t, prev_rx, prev_tx = map(float, f.read().split())
            dt = now - prev_t
            # Sanity checks: sample must be recent and counters must not have
            # gone backwards (which would indicate a reboot or counter wrap)
            if 0 < dt < 300 and rx_bytes >= prev_rx and tx_bytes >= prev_tx:
                rx_kbps = round((rx_bytes - prev_rx) / 1024 / dt, 1)
                tx_kbps = round((tx_bytes - prev_tx) / 1024 / dt, 1)
        except (OSError, ValueError, KeyError, TypeError):
            # Corrupted or unreadable state file: treat as "no previous sample"
            rx_kbps = None
            tx_kbps = None

    # Save the current counters for the next run
    with open(NET_STATE, "w") as f:
        f.write(f"{now} {rx_bytes} {tx_bytes}")

    return rx_kbps, tx_kbps

# Return top processes sorted by resident memory (RSS).

# Uses `ps` and returns a list of dicts with the keys:
# name, mem_pct (% of RAM), cpu_pct (% of one CPU), rss_mb (resident set
# size in megabytes).
def get_top_processes(limit=5):
    cmd = ["ps", "-eo", "comm,%mem,%cpu,rss", "--sort=-rss", "--no-headers"]
    try:
        res = subprocess.run(cmd, check=False, capture_output=True, text=True, timeout=3)
    except (OSError, subprocess.SubprocessError):
        return []

    procs = []
    for line in res.stdout.strip().splitlines()[:limit]:
        try:
            # In case name contains space
            name, mem, cpu, rss = line.rsplit(None, 3)
            procs.append({
                "name": name,
                "mem_pct": float(mem),
                "cpu_pct": float(cpu),
                "rss_mb": round(int(rss) / 1024, 1),
            })
        except ValueError:
            continue
    return procs

# Read CPU load, uptime, RAM, SoC temperature, and disk usage.

# Returns a dict that becomes the "system" object in status.json.
# Values that cannot be read on this hardware (e.g. temperature or CPU
# frequency) are returned as None.
def get_system_stats():
    # 1-, 5- and 15-minute load averages
    with open("/proc/loadavg") as f:
        load1, load5, load15 = f.read().split()[:3]

    # First field of /proc/uptime is seconds since boot
    with open("/proc/uptime") as f:
        uptime_sec = int(float(f.read().split()[0]))

    # Parse memory info from /proc/meminfo (values are in kB)
    mem = {}
    with open("/proc/meminfo") as f:
        for line in f:
            key, val = line.split(":")
            mem[key] = int(val.strip().split()[0])

    ram_total_mb = round(mem["MemTotal"] / 1024)
    # "Used" is computed from MemAvailable, so reclaimable cache is not counted as used
    ram_used_mb = round((mem["MemTotal"] - mem["MemAvailable"]) / 1024)

    # Calculate swap usage percentage
    swap_total = mem.get("SwapTotal", 0)
    swap_free = mem.get("SwapFree", 0)
    swap_pct = round(((swap_total - swap_free) / swap_total) * 100, 1) if swap_total > 0 else 0.0

    # Read SoC thermal zone temperature in Celsius.
    # The kernel reports millidegrees; the first available zone is used.
    temp_c = None
    for zone in ("/sys/class/thermal/thermal_zone0/temp", "/sys/class/thermal/thermal_zone1/temp"):
        if os.path.exists(zone):
            with open(zone) as f:
                temp_c = round(int(f.read().strip()) / 1000.0, 1)
            break

    # Read current CPU frequency (kHz -> MHz)
    cpu_freq_mhz = None
    freq_path = "/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq"
    if os.path.exists(freq_path):
        with open(freq_path) as f:
            cpu_freq_mhz = round(int(f.read().strip()) / 1000)

    # Check root partition disk space
    disk = shutil.disk_usage("/")

    # Network throughput (None on the first run, see get_net_speed)
    rx_kbps, tx_kbps = get_net_speed()

    return {
        "load": f"{load1} / {load5} / {load15}",  # Display string for the dashboard
        "load1": float(load1),  # Numeric 1-minute load, used for the history chart
        "uptime_sec": uptime_sec,
        "ram_used_mb": ram_used_mb,
        "ram_total_mb": ram_total_mb,
        "ram_pct": round((ram_used_mb / ram_total_mb) * 100, 1),
        "temp_c": temp_c,
        "disk_used_gb": round(disk.used / (1024**3), 1),
        "disk_total_gb": round(disk.total / (1024**3), 1),
        "swap_pct": swap_pct,
        "cpu_freq_mhz": cpu_freq_mhz,
        "net_rx_kbps": rx_kbps,
        "net_tx_kbps": tx_kbps,
    }

# Query running and stopped Docker containers.

# Runs `docker ps -a` with a custom pipe-separated format and returns a
# list of dicts (name, state, status, image) sorted by container name.
# "state" is the machine-readable state (e.g. "running", "exited"), while
# "status" is the human-readable text (e.g. "Up 3 hours").
def get_containers():
    cmd = ["docker", "ps", "-a", "--format", "{{.Names}}|{{.State}}|{{.Status}}|{{.Image}}"]
    try:
        res = subprocess.run(cmd, check=False, capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return []

    containers = []
    for line in res.stdout.strip().splitlines():
        if line:
            # maxsplit=3 keeps any '|' inside the image name intact
            name, state, status, image = line.split("|", 3)
            containers.append({"name": name, "state": state, "status": status, "image": image})

    return sorted(containers, key=lambda c: c["name"])

# Measure TCP or HTTP response latency in milliseconds.

# Args:
# item: one entry of CHECKS.

# Returns:
# A dict with: name, ok (bool), code (HTTP status, "TCP" or "ERR") and
# ms (latency in milliseconds, or None when the check failed).
def check_latency(item):
    start = time.perf_counter()
    try:
        if item["type"] == "http":
            # HEAD is used so no response body has to be downloaded
            req = urllib.request.Request(item["url"], method="HEAD", headers={"User-Agent": "SulacoMonitor/1.0"})
            try:
                with urllib.request.urlopen(req, timeout=4) as resp:
                    code = resp.status
            except urllib.error.HTTPError as err:
                # 401/403 means auth is working and service is reachable
                code = err.code
            ms = round((time.perf_counter() - start) * 1000, 1)
            # Anything below 500 counts as "up"; 5xx means the service is broken
            return {"name": item["name"], "ok": code < 500, "code": code, "ms": ms}

        if item["type"] == "tcp":
            # A successful TCP handshake is enough to consider the port reachable
            with socket.create_connection((item["host"], item["port"]), timeout=3):
                ms = round((time.perf_counter() - start) * 1000, 1)
                return {"name": item["name"], "ok": True, "code": "TCP", "ms": ms}
    except (OSError, ValueError):
        # Timeout, DNS failure, connection refused, TLS error, etc.
        return {"name": item["name"], "ok": False, "code": "ERR", "ms": None}

    return {"name": item["name"], "ok": False, "code": "ERR", "ms": None}


def main():
    """Collect metrics, append to RAM history, and write JSON atomically."""
    os.makedirs(OUT_DIR, exist_ok=True)
    sys_stats = get_system_stats()

    # Load existing history from RAM if available
    history = []
    if os.path.exists(OUT_FILE):
        try:
            with open(OUT_FILE) as f:
                history = json.load(f).get("history", [])
        except (OSError, json.JSONDecodeError, ValueError):
            # Corrupted or partially written file: start a fresh history
            history = []

    # Append current sample and keep only last MAX_POINTS items.
    # A missing temperature is stored as 0 so the chart always gets a number.
    history.append({
        "ram": sys_stats["ram_pct"],
        "load": sys_stats["load1"],
        "temp": sys_stats["temp_c"] or 0,
    })
    history = history[-MAX_POINTS:]

    # Final document consumed by the dashboard (see index.html)
    payload = {
	"ts": int(time.time()),
        "updated_at": datetime.now(UTC).strftime("%Y-%m-%d %H:%M:%S UTC"),
        "host": os.uname().nodename,
        "system": sys_stats,
        "history": history,
        "containers": get_containers(),
        "services": [check_latency(c) for c in CHECKS],
        "processes": get_top_processes(),
    }

    # Atomic write: write to temp file first, then rename.
    # os.replace() is atomic on the same filesystem, so the web server never
    # serves a half-written JSON file.
    tmp_file = OUT_FILE + ".tmp"
    with open(tmp_file, "w") as f:
        json.dump(payload, f)
    os.chmod(tmp_file, 0o644)  # World-readable so the web server can serve it
    os.replace(tmp_file, OUT_FILE)


if __name__ == "__main__":
    main()

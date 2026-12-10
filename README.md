# sulaco // ARM Linux Homelab & Telemetry Dashboard
[![CI](https://github.com/grabowskiwt/homelab/actions/workflows/ci.yml/badge.svg)](https://github.com/grabowskiwt/homelab/actions/workflows/ci.yml)
---
Self-hosted, containerized homelab infrastructure running 24/7 on an **Orange Pi** (ARM, 1 GB RAM), paired with a custom, zero-dependency system and service monitoring dashboard.

![Dashboard Preview](docs/dashboard.png)

## Architecture & Design Decisions

Designed specifically for resource-constrained embedded hardware without sacrificing observability or security:

- **Zero SD Card Wear (`tmpfs`):** Instead of heavy time-series databases (Prometheus/InfluxDB), a lightweight Python collector (`collector.py`) scrapes `/proc`, `/sys/class/thermal`, and Docker sockets every minute and performs atomic writes (`os.replace`) directly to RAM (`/dev/shm/homelab-status/status.json`).
- **Minimal Footprint (~15 KB Frontend):** Static HTML/CSS/JS dashboard styled with the **Gruvbox Dark** palette, rendering inline SVG gauges and sparklines with zero external libraries or build steps.
- **Zero Exposed WAN Ports:** All public services are routed exclusively through an outbound **Cloudflare Tunnel** (`cloudflared`), while administrative access is restricted to a private **Tailscale** mesh VPN and key-only SSH hardened with `fail2ban`.

## Stack Overview

| Service | Image / Runtime | Purpose |
| :--- | :--- | :--- |
| **`status-web`** | Nginx Alpine + Python 3 | Real-time node telemetry, container health & HTTP/TCP latency probes |
| **`cloudflared`** | `cloudflare/cloudflared` | Zero-trust encrypted ingress tunnel (no router port forwarding) |
| **`tailscale`** | `tailscale/tailscale` | WireGuard-based mesh VPN for private remote management |
| **`radicale`** | `tomsquest/docker-radicale` | Self-hosted CalDAV/CardDAV calendar & contacts server |
| **`dufs`** | `sigoden/dufs` | Lightweight Rust file & WebDAV server |

## Repository Structure

```text
homelab/
├── docker-compose.yml       # Multi-container stack definition
├── .env.example             # Environment variables template
├── .gitignore               # Excludes secrets, runtime state & persistent volumes
├── README.md
├── radicale/
│   └── config/              # CalDAV/CardDAV server & ACL configuration
└── status-web/
    ├── Dockerfile           # Minimal Nginx Alpine image
    ├── collector.py         # Host & Docker telemetry scraper (/proc, /sys, HTTP/TCP)
    └── index.html           # Single-file Gruvbox dashboard UI

```

## Deployment

### 1. Clone & configure environment

```bash
git clone https://github.com/grabowskiwt/homelab.git
cd homelab
cp .env.example .env
# Fill in TUNNEL_TOKEN, DUFS_AUTH, TS_AUTHKEY, and service URLs in .env
```

### 2. Initialize RAM telemetry & cron job

```bash
mkdir -p /dev/shm/homelab-status
chmod +x status-web/collector.py
python3 status-web/collector.py
```

Add to `crontab -e`:

```cron
@reboot mkdir -p /dev/shm/homelab-status && /usr/bin/python3 /home/<user>/homelab/status-web/collector.py >> /dev/shm/homelab-status/collector.log 2>&1
* * * * * /usr/bin/python3 /home/<user>/homelab/status-web/collector.py

```

### 3. Start the stack

```bash
docker compose up -d --build
```


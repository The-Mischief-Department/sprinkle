# Spice Rack

Keeps track of which spices Sam has, where each one lives, and how much is left, and builds the grocery list.

- **Kitchen screen** (`/kitchen.html`, 7 inch Pi touch screen + USB barcode scanner): scan a jar to see where it goes or
  add it, set Full / Half / Low / Out with one tap, browse a shelf, tick off the grocery list.
- **Desktop** (`/`, at `https://spice.example.com`): every location as a shelf; drag spices between shelves, click to edit,
  import a whole list (paste or CSV), grocery list with copy-to-clipboard, and a recipe check ("do I have these?").
- **Claude (MCP)** at `POST /mcp`: the chef Claude checks a recipe's spices, sees what's low, and adds to the grocery list.

Locations start as your kitchen: Upper cabinet rows 1–3, Lower cabinet rows 1–2, Drawer (add/rename on the desktop).
Marking a spice **Low** or **Out** puts it on the grocery list; ticking it off as bought sets the jar back to **Full**.
Unknown barcodes are looked up on [Open Food Facts](https://world.openfoodfacts.org) (free, no key) and cached.

## Get it running

Needs: Node 22+, PostgreSQL. Full steps (local, Docker, your own image, k3s/Kubernetes, every environment variable, optional
integrations and troubleshooting) are in **[docs/GETTING_STARTED.md](docs/GETTING_STARTED.md)**.

```bash
docker run -d --name spice-pg -e POSTGRES_HOST_AUTH_METHOD=trust -p 5432:5432 postgres:16 && docker exec spice-pg createdb -U postgres spice_rack
npm ci
DATABASE_URL=postgres://postgres@127.0.0.1:5432/spice_rack KIOSK_KEY=$(openssl rand -hex 24) npm start   # http://localhost:8080
```

Part of [The Mischief Department](https://github.com/The-Mischief-Department): self-hostable apps for home labs, MIT licensed.
An MCP server for these apps is in [mischief-mcp](https://github.com/The-Mischief-Department/mischief-mcp).

## How it fits together

```
kitchen Pi (Chromium kiosk) ──LAN──▶ NodePort 30110 ─┐
desktop / phone ──▶ Cloudflare Access ──▶ tunnel ─────┼─▶ spice-rack pod (k3s) ──▶ shared Postgres (spice_rack DB)
chef Claude (MCP + service token) ──▶ Access ──▶ tunnel ┘
```

The Pi only shows a web page; every tap and scan goes to the pod. Screens update live (server-sent events) when anything
changes, including Claude's edits.

## Develop

```bash
npm ci
# tests need a throwaway Postgres; every table in it is dropped first
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/spice_test npm test
DATABASE_URL=postgres://... KIOSK_KEY=$(openssl rand -hex 24) npm start   # :8080 desktop (no Access check in dev), :8081 kitchen
```

| Env | Meaning |
|---|---|
| `DATABASE_URL` | Postgres DSN (required). Tables are created on start. |
| `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` | Cloudflare Access JWT check on port 8080. Required when `NODE_ENV=production`. |
| `KIOSK_KEY` | ≥24 chars. Enables the kitchen port (8081). Open `/?key=<KIOSK_KEY>` once; a cookie keeps it. |
| `BARCODE_LOOKUP=off` | Skip Open Food Facts. |

## Claude (MCP)

Tools: `get_spice_rack`, `list_spices`, `check_spices`, `add_spices`, `update_spice`, `remove_spice`, `get_grocery_list`,
`add_to_grocery_list`, `mark_bought`, `remove_from_grocery_list`.

```bash
claude mcp add --transport http spice-rack https://spice.example.com/mcp \
  --header "CF-Access-Client-Id: <service token id>" --header "CF-Access-Client-Secret: <service token secret>"
```

## Deploy (home k3s, all arm64)

Release: `git tag v0.1.0 && git push origin v0.1.0` builds `ghcr.io/the-mischief-department/spice-rack:v0.1.0` (pinned in
`deploy/k8s/spice-rack.yaml`; bump with `kubectl -n spice-rack set image deploy/spice-rack spice-rack=...:vX.Y.Z`).

First time (each step needs the owner's OK, per the cluster runbook):

1. Database: add `spice_rack` / `spice_rack_app` / `SPICE_RACK_DB_PASSWORD` to chief-of-staff `deploy/database`
   (databases.yaml + bootstrap Job env), create Secret `spice-rack-db` in `database` (keys `password`, `url`),
   re-run the bootstrap Job.
2. Cloudflare: Access application **spice** for `spice.example.com` (owner one-time PIN + a Service Auth policy with a
   service token for Claude), then the tunnel ingress entry
   `spice.example.com → http://spice-rack.spice-rack.svc.cluster.local:8080` in chief-of-staff `60-cloudflared.yaml`,
   `cloudflared tunnel route dns chief-of-staff-assistant spice.example.com`, apply + restart cloudflared.
3. Namespace secrets: `ghcr-pull` (copy from personal-platform) and `spice-rack-env` (`DATABASE_URL`, `CF_ACCESS_AUD`,
   `KIOSK_KEY`), then `kubectl apply -f deploy/k8s/spice-rack.yaml`.
4. Verify: `rollout status`, `/healthz`, `curl -sI https://spice.example.com` redirects to Access,
   `http://192.0.2.155:30110/` answers 401 without the key.

## Kitchen screen

Hardware: the Raspberry Pi with the 7 inch touch screen, plus any **wired USB barcode scanner that works in keyboard
(HID) mode**. Those need no drivers: the scanner types the digits and presses Enter, which the page treats as a scan.
A basic 1D scanner reads the UPC/EAN codes on spice jars; a 2D one also reads QR codes. Expect roughly $20–40.

On the Pi (Raspberry Pi OS with desktop):

```bash
scp kiosk/setup-kiosk.sh pi@<kitchen-pi>:   # the repo is private, so copy the script over
bash setup-kiosk.sh "http://192.0.2.155:30110/?key=<KIOSK_KEY>"
sudo reboot
```

It opens Chromium full screen at login, keeps the screen awake and reopens the browser if it closes. The page has its
own on-screen keyboard for typing names. After 90 s without a touch it goes back to the home screen.

## Later: the scale

`spices` already has `weight_g`, `tare_g`, `full_weight_g` and `weighed_at`. A load cell (HX711) on the Pi can post a
weight for the jar just scanned; the level then comes from `(weight - tare) / (full - tare)` instead of a tap.

# Getting started: Sprinkle

*Sprinkle was formerly called `spice-rack`; the repository is now `sprinkle` (the old GitHub URL redirects). Environment variable prefixes, API paths and Python package names keep their original names.*

Spice Rack tracks which spices you have, where each lives and how much is left, and builds the grocery list. It serves a
desktop page, a touch-screen "kitchen" page (with barcode-scanner support) and an MCP endpoint, from one small Node app
backed by PostgreSQL.

## 1. What you need

| Need | For | Check |
|---|---|---|
| Node.js 22+ and npm | run and test | `node --version` |
| PostgreSQL 14+ (Docker is easiest) | the data | `docker --version` |
| Docker (optional) | image | |
| `kubectl` + k3s/Kubernetes (optional) | deploy | |
| Raspberry Pi + 7" touch screen + USB barcode scanner (optional) | kitchen screen | |

## 2. Run it locally

```bash
docker run -d --name spice-pg -e POSTGRES_HOST_AUTH_METHOD=trust -p 5432:5432 postgres:16
docker exec spice-pg createdb -U postgres spice_rack
docker exec spice-pg createdb -U postgres spice_test

git clone https://github.com/The-Mischief-Department/sprinkle.git
cd sprinkle
npm ci

# tests (use a throw-away database: every table in it is dropped first)
TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/spice_test npm test

# run
DATABASE_URL=postgres://postgres@127.0.0.1:5432/spice_rack KIOSK_KEY=$(openssl rand -hex 24) npm start
```

- Desktop page: <http://localhost:8080/> (outside production there is no login: **keep it on localhost or a trusted LAN**).
- Kitchen screen: <http://localhost:8081/?key=YOUR_KIOSK_KEY> (the key is only needed once; a cookie remembers it).
- Health: `curl http://localhost:8080/healthz`.
- Tables are created on start. Set `BARCODE_LOOKUP=off` to skip the Open Food Facts barcode lookup.

## 3. MCP: use it from Claude

`POST /mcp` on port 8080 speaks MCP over streamable HTTP. Tools: `get_spice_rack`, `list_spices`, `check_spices`, `add_spices`,
`update_spice`, `remove_spice`, `get_grocery_list`, `add_to_grocery_list`, `mark_bought`, `remove_from_grocery_list`.

```bash
# local, no auth in dev mode
claude mcp add --transport http sprinkle http://localhost:8080/mcp

# behind Cloudflare Access with a service token
claude mcp add --transport http sprinkle https://spice.example.com/mcp \
  --header "CF-Access-Client-Id: <service token id>" --header "CF-Access-Client-Secret: <service token secret>"
```

Claude Desktop (`claude_desktop_config.json`), via the `mcp-remote` bridge:

```json
{ "mcpServers": { "sprinkle": { "command": "npx", "args": ["-y", "mcp-remote", "http://localhost:8080/mcp"] } } }
```

## 4. Docker

```bash
docker build -t sprinkle:local .
docker run --rm -p 8080:8080 -p 8081:8081 \
  -e NODE_ENV=development \
  -e DATABASE_URL=postgres://postgres@host.docker.internal:5432/spice_rack \
  -e KIOSK_KEY=$(openssl rand -hex 24) \
  sprinkle:local
```

The image sets `NODE_ENV=production`, and in production the app **refuses to start** without `CF_ACCESS_TEAM_DOMAIN` and
`CF_ACCESS_AUD` (it verifies Cloudflare Access JWTs). Either run behind Cloudflare Access and set both, or, on a trusted LAN
only, pass `-e NODE_ENV=development` as above (no login on port 8080). `host.docker.internal` works on macOS/Windows; on Linux
add `--add-host=host.docker.internal:host-gateway`.

## 5. Build and publish your own image

The manifest references `ghcr.io/the-mischief-department/sprinkle:v0.1.0`, which **does not exist until you build it**.

```bash
docker login ghcr.io -u <your-github-user>        # token with write:packages
docker buildx build --platform linux/amd64,linux/arm64 -t ghcr.io/<you>/sprinkle:v0.1.0 --push .
```

Or fork the repository and push a tag (`git tag v0.1.0 && git push origin v0.1.0`): `.github/workflows/build-image.yml`
tests and pushes the image to `ghcr.io/<owner>/sprinkle` with the built-in `GITHUB_TOKEN`. Make the package public or
create a pull secret. Then edit `image:` in `deploy/k8s/sprinkle.yaml`.

## 6. Deploy to k3s / Kubernetes

```bash
# 1. Secret with the three values the Deployment reads (keys are exactly these)
kubectl create namespace sprinkle
kubectl -n sprinkle create secret generic sprinkle-env \
  --from-literal=DATABASE_URL='postgres://USER:PASSWORD@POSTGRES_HOST:5432/spice_rack' \
  --from-literal=CF_ACCESS_AUD='<Access application AUD tag>' \
  --from-literal=KIOSK_KEY="$(openssl rand -hex 24)"

# 2. (only if your image is private)
kubectl -n sprinkle create secret docker-registry ghcr-pull --docker-server=ghcr.io \
  --docker-username=<user> --docker-password=<token with read:packages>

# 3. Apply, then check
kubectl apply -f deploy/k8s/sprinkle.yaml
kubectl -n sprinkle rollout status deploy/sprinkle
curl -sI http://<node-ip>:30110/        # kitchen NodePort: 401 without the key
```

Edit before applying: `CF_ACCESS_TEAM_DOMAIN` (currently `example.cloudflareaccess.com`) and the image.

**No Cloudflare?** The manifest runs in production mode, which needs Cloudflare Access. To run without it, add
`NODE_ENV=development` to the container's `env:` (no login on 8080: expose only on a trusted network, or put your own
authenticating proxy in front).

Notes:

- The namespace is labelled `registry.example.com/database-client: "true"`; that matched the original cluster's shared-Postgres
  NetworkPolicy. Delete it or use your own label.
- The Deployment has no volume: all data lives in Postgres, so the pod can run on any node.
- The desktop Service (`sprinkle`, port 8080) is a ClusterIP meant to sit behind your tunnel/ingress; the kitchen Service is a
  NodePort (30110) for the home network.

## 7. The kitchen screen (optional hardware)

A Raspberry Pi with Raspberry Pi OS (desktop), a 7" touch screen and a wired USB barcode scanner in keyboard (HID) mode.
Copy `kiosk/setup-kiosk.sh` to the Pi (for example `scp kiosk/setup-kiosk.sh pi@<kitchen-pi>:`; if you cloned the repository
on the Pi, run it from there) and run:

```bash
bash setup-kiosk.sh "http://<node-ip>:30110/?key=<KIOSK_KEY>"
sudo reboot
```

It starts Chromium full screen at login and re-opens it if it closes.

## 8. Configuration reference

| Variable | Purpose | Example (placeholder) |
|---|---|---|
| `DATABASE_URL` | PostgreSQL DSN (required). Tables are created on start. | `postgres://postgres@127.0.0.1:5432/spice_rack` |
| `CF_ACCESS_TEAM_DOMAIN` | Cloudflare Access team domain. Required when `NODE_ENV=production`. | `yourteam.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | Access application AUD tag(s), comma separated. Required in production. | `REPLACE_WITH_AUD_TAG` |
| `KIOSK_KEY` | At least 24 characters. Enables the kitchen port (8081). | `$(openssl rand -hex 24)` |
| `KIOSK_PORT` / `PORT` | Port overrides (default 8081 / 8080). | `8081` |
| `BARCODE_LOOKUP` | `off` skips Open Food Facts lookups. | `off` |
| `NODE_ENV` | `production` enforces Cloudflare Access verification. | `development` |
| `TEST_DATABASE_URL` | Tests only. **Every table in this database is dropped.** | `postgres://postgres@127.0.0.1:5432/spice_test` |

## 9. Optional integrations

- **Cloudflare Access + tunnel**: how the original deployment is exposed; entirely optional, see above.
- **chief-of-staff / shared Postgres** (not published): the original database setup lived there. Use any Postgres.

## 10. Troubleshooting

| Symptom | Likely cause |
|---|---|
| Container exits "Refusing to start in production without CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD" | See step 4/6: set both, or use development mode on a trusted LAN. |
| "KIOSK_KEY must be at least 24 characters" | Use `openssl rand -hex 24`. |
| `npm test` drops your data | `TEST_DATABASE_URL` pointed at a real database. Use a throw-away one. |

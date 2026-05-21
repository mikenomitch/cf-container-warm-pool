# Warm Pool Example

A complete example demonstrating the warm pool pattern with Cloudflare Containers.

## Setup

```bash
npm install
```

### Configure KV cache (required for this example)

Create a KV namespace for `CONTAINER_ID_CACHE` and update `wrangler.jsonc`:

```bash
wrangler kv namespace create CONTAINER_ID_CACHE
wrangler kv namespace create --preview CONTAINER_ID_CACHE
```

Replace `<kv-id>` and `<kv-preview-id>` in `example/wrangler.jsonc` with the returned IDs.

## Development

```bash
npm run dev
```

## Endpoints

- `POST /start-pool` - Configure the pool and start the warming loop (call once after deploy)
- `GET /stats` - Shows pool statistics (warm, assigned, total counts)
- `POST /shutdown-prewarmed` - Stops all unassigned pre-warmed containers
- `GET /instance/:id/*` - Routes request to a container by session ID

## Deploy

```bash
npm run deploy
```

## How it Works

1. The Worker exports two Durable Objects:
   - `MyContainer` - Your container (extends `@cloudflare/containers`)
   - `WarmPool` - Manages the pool of pre-warmed containers

2. Call `POST /start-pool` once to configure the pool and start the warming loop

3. The pool pre-warms `warmTarget` containers so they're ready before requests arrive

4. `pool.getContainer(id)` returns a 1:1 mapped container for each session ID — using a warm container if available, or starting a new one

5. A background alarm periodically health-checks containers and replenishes the pool

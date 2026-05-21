/**
 * cf-container-warm-pool
 *
 * A warm pool manager for Cloudflare Containers and the Sandbox SDK.
 * Pre-warm containers and acquire them on-demand with automatic lifecycle management.
 *
 * @example
 * ```ts
 * import { createWarmPool, getWarmPool, WarmPool } from 'cf-container-warm-pool';
 * import { Container } from '@cloudflare/containers';
 *
 * export class MyContainer extends Container<Env> {
 *   defaultPort = 8080;
 *
 *   async onStop() {
 *     const pool = getWarmPool(this.env.WARM_POOL);
 *     await pool.reportStopped(this.ctx.id.toString());
 *   }
 * }
 *
 * export { WarmPool };
 *
 * export default {
 *   async fetch(request: Request, env: Env) {
 *     const url = new URL(request.url);
 *
 *     // POST /start-pool — call once after deploy
 *     if (url.pathname === '/start-pool' && request.method === 'POST') {
 *       await createWarmPool(env.WARM_POOL, env.CONTAINER, { warmTarget: 3 });
 *       return new Response('Pool started');
 *     }
 *
 *     // Every other request — lightweight, no config overhead
 *     const pool = getWarmPool(env.WARM_POOL, env.CONTAINER);
 *     const container = await pool.getContainer('session-123');
 *     return container.fetch(request);
 *   }
 * };
 * ```
 */

// Core pool management
export { WarmPool } from './pool.js';
export { createWarmPool, getWarmPool } from './client.js';

// Types
export type {
  WarmPoolClient,
  GetWarmPoolOptions,
} from './client.js';

export type {
  WarmPoolConfig,
  PoolStats,
} from './types.js';

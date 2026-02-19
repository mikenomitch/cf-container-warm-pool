import type {
  WarmPoolConfig,
  PoolStats,
  PoolConfigInternal,
} from './types.js';
import type { WarmPool } from './pool.js';

interface ContainerState {
  status: 'running' | 'stopping' | 'stopped' | 'healthy' | 'stopped_with_code';
}

interface ContainerWithState {
  getState(): Promise<ContainerState>;
}

/**
 * Options for `getPool()` — the lightweight client used on every request.
 * Does not include pool configuration (warmTarget, refreshInterval) since
 * those are only sent once via `createWarmPool()`.
 */
export interface GetPoolOptions {
  /**
   * Name of the pool instance.
   * Must match the `poolName` passed to `createWarmPool()`.
   * @default 'global-pool'
   */
  poolName?: string;

  /**
   * Optional KV namespace for cached `sessionId -> containerId` lookups.
   */
  idCache?: KVNamespace;
}

/**
 * Client for interacting with a WarmPool Durable Object.
 *
 * Use `getPool()` in your Worker fetch handler to get this client on every request.
 *
 * @example
 * ```ts
 * const pool = getPool(env.WARM_POOL, env.CONTAINER, {
 *   idCache: env.CONTAINER_ID_CACHE,
 * });
 *
 * const container = await pool.getContainer('session-123');
 * return container.fetch(request);
 * ```
 */
export interface WarmPoolClient {
  /**
   * Get a container by ID from the warm pool
   *
   * If this ID already has an assigned container, returns the same container.
   * If not, assigns a warm container from the pool.
   * If no warm containers available, starts a new one.
   *
   * @param id - Unique identifier for this container session
   * @returns A container stub ready to use
   */
  getContainer(id: string): Promise<DurableObjectStub>;

  /**
   * Get current pool statistics
   */
  stats(): Promise<PoolStats>;

  /**
   * Shutdown all pre-warmed (unassigned) containers
   */
  shutdownPrewarmed(): Promise<void>;
}

/**
 * Create and configure a warm pool.
 *
 * Sends configuration to the Durable Object and kicks off the background
 * alarm loop that pre-warms containers.  Call this once — for example in a
 * `POST /start-pool` endpoint — rather than on every request.
 *
 * @param poolNamespace - The WarmPool Durable Object namespace binding
 * @param containerNamespace - The Container Durable Object namespace binding
 * @param config - Pool configuration options
 *
 * @example
 * ```ts
 * // POST /start-pool — call once after deploy
 * if (url.pathname === '/start-pool' && request.method === 'POST') {
 *   await createWarmPool(env.WARM_POOL, env.CONTAINER, {
 *     warmTarget: 3,
 *     idCache: env.CONTAINER_ID_CACHE,
 *   });
 *   return new Response('Pool started');
 * }
 * ```
 */
export async function createWarmPool(
  poolNamespace: DurableObjectNamespace<WarmPool>,
  containerNamespace: { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): DurableObjectStub },
  config?: WarmPoolConfig
): Promise<void> {
  const poolName = config?.poolName ?? 'global-pool';
  const poolId = poolNamespace.idFromName(poolName);
  const poolStub = poolNamespace.get(poolId);

  const { poolName: _, idCache: _kv, ...poolConfig } = config ?? {};
  await poolStub.configure(poolConfig);
}

/**
 * Get a lightweight pool client for use on every request.
 *
 * This does NOT send configuration — call `createWarmPool()` once first
 * (e.g. via a `/start-pool` endpoint) to configure and start the pool.
 *
 * @param poolNamespace - The WarmPool Durable Object namespace binding
 * @param containerNamespace - The Container Durable Object namespace binding
 * @param options - Optional pool name and KV cache
 * @returns A WarmPoolClient for acquiring and managing containers
 *
 * @example
 * ```ts
 * const pool = getPool(env.WARM_POOL, env.CONTAINER, {
 *   idCache: env.CONTAINER_ID_CACHE,
 * });
 *
 * const container = await pool.getContainer(sessionId);
 * return container.fetch(request);
 * ```
 */
export function getPool(
  poolNamespace: DurableObjectNamespace<WarmPool>,
  containerNamespace: { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): DurableObjectStub },
  options?: GetPoolOptions
): WarmPoolClient {
  const poolName = options?.poolName ?? 'global-pool';
  const poolId = poolNamespace.idFromName(poolName);
  const poolStub = poolNamespace.get(poolId);
  const kvStore = options?.idCache;
  const getCacheKey = (id: string) => `${poolName}:${id}`;

  const resolveFromCache = async (id: string): Promise<DurableObjectStub | null> => {
    if (!kvStore) return null;

    const mappedContainerId = await kvStore.get<string>(getCacheKey(id));
    if (!mappedContainerId) return null;

    const cachedContainerId = containerNamespace.idFromName(mappedContainerId);
    const container = containerNamespace.get(cachedContainerId);
    const containerWithState = container as unknown as ContainerWithState;

    try {
      const state = await containerWithState.getState();
      if (state.status === 'running' || state.status === 'healthy') {
        return container;
      }
    } catch (_error) {
      // Ignore and fall back to warm-pool
    }

    await kvStore.delete(getCacheKey(id));
    return null;
  };

  return {
    async getContainer(id: string): Promise<DurableObjectStub> {
      const cachedContainer = await resolveFromCache(id);
      if (cachedContainer) {
        return cachedContainer;
      }

      const containerUUID = await poolStub.getContainer(id);
      if (kvStore) {
        await kvStore.put(getCacheKey(id), containerUUID);
      }

      const doId = containerNamespace.idFromName(containerUUID);
      return containerNamespace.get(doId);
    },

    async stats(): Promise<PoolStats> {
      const doClient = poolStub as unknown as {
        getStats: () => Promise<PoolStats>;
        stats?: () => Promise<PoolStats>;
      };

      try {
        return await doClient.getStats();
      } catch (_error) {
        if (typeof doClient.stats === 'function') {
          return doClient.stats();
        }
        throw _error;
      }
    },

    async shutdownPrewarmed(): Promise<void> {
      await poolStub.shutdownPrewarmed();
    },
  };
}

/**
 * Get the WarmPool Durable Object stub for RPC calls
 *
 * Use this to call reportStopped() from your container's onStop() method.
 *
 * @param poolNamespace - The WarmPool Durable Object namespace binding
 * @param poolName - Name of the pool instance (default: 'global-pool'). Use this if you have multiple container types.
 * @returns The WarmPool Durable Object stub with RPC methods
 *
 * @example
 * ```ts
 * import { getWarmPool } from 'cf-container-warm-pool';
 *
 * export class MyContainer extends Container<Env> {
 *   async onStop() {
 *     const pool = getWarmPool(this.env.WARM_POOL);
 *     await pool.reportStopped(this.ctx.id.toString());
 *   }
 * }
 * ```
 */
export function getWarmPool(
  poolNamespace: DurableObjectNamespace<WarmPool>,
  poolName: string = 'global-pool'
): DurableObjectStub<WarmPool> {
  const poolId = poolNamespace.idFromName(poolName);
  return poolNamespace.get(poolId);
}

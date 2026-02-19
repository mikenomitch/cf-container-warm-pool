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

type ContainerNamespace = {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
};

/**
 * Options for `getWarmPool()` when used with a container namespace.
 */
export interface GetWarmPoolOptions {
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
 * @example
 * ```ts
 * const pool = getWarmPool(env.WARM_POOL, env.CONTAINER, {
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
 *   });
 *   return new Response('Pool started');
 * }
 * ```
 */
export async function createWarmPool(
  poolNamespace: DurableObjectNamespace<WarmPool>,
  containerNamespace: ContainerNamespace,
  config?: WarmPoolConfig
): Promise<void> {
  const poolName = config?.poolName ?? 'global-pool';
  const poolId = poolNamespace.idFromName(poolName);
  const poolStub = poolNamespace.get(poolId);

  const { poolName: _, idCache: _kv, ...poolConfig } = config ?? {};
  await poolStub.configure(poolConfig);
}

/**
 * Get a pool client or raw DO stub.
 *
 * **With `containerNamespace`** — returns a `WarmPoolClient` for use on
 * every request.  This does NOT send configuration; call `createWarmPool()`
 * once first (e.g. via a `/start-pool` endpoint).
 *
 * **Without `containerNamespace`** — returns the raw Durable Object stub
 * so you can call `reportStopped()` from your container's `onStop()`.
 *
 * @example
 * ```ts
 * // In your Worker fetch handler (per-request)
 * const pool = getWarmPool(env.WARM_POOL, env.CONTAINER, {
 *   idCache: env.CONTAINER_ID_CACHE,
 * });
 * const container = await pool.getContainer(sessionId);
 * return container.fetch(request);
 * ```
 *
 * @example
 * ```ts
 * // In your Container's onStop()
 * const pool = getWarmPool(this.env.WARM_POOL);
 * await pool.reportStopped(this.ctx.id.toString());
 * ```
 */
export function getWarmPool(
  poolNamespace: DurableObjectNamespace<WarmPool>,
  containerNamespace: ContainerNamespace,
  options?: GetWarmPoolOptions,
): WarmPoolClient;
export function getWarmPool(
  poolNamespace: DurableObjectNamespace<WarmPool>,
  poolName?: string,
): DurableObjectStub<WarmPool>;
export function getWarmPool(
  poolNamespace: DurableObjectNamespace<WarmPool>,
  containerNamespaceOrPoolName?: ContainerNamespace | string,
  options?: GetWarmPoolOptions,
): WarmPoolClient | DurableObjectStub<WarmPool> {
  // Raw DO stub overload (for onStop / reportStopped)
  if (
    containerNamespaceOrPoolName === undefined ||
    typeof containerNamespaceOrPoolName === 'string'
  ) {
    const poolName = containerNamespaceOrPoolName ?? 'global-pool';
    const poolId = poolNamespace.idFromName(poolName);
    return poolNamespace.get(poolId);
  }

  // WarmPoolClient overload (per-request)
  const containerNamespace = containerNamespaceOrPoolName;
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

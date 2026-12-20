/**
 * Bounded LRU + TTL cache with stale-while-revalidate (SWR) and
 * single-flight in-process request deduplication.
 */

export interface TtlCacheOptions {
  /** Maximum number of entries retained in memory. */
  maxEntries: number;
  /** Default time-to-live in milliseconds. */
  ttlMs: number;
  /** Optional grace period after TTL during which stale values can be served while revalidating. */
  staleWhileRevalidateMs?: number;
}

export interface TtlCacheLoadOptions {
  ttlMs?: number;
  staleWhileRevalidateMs?: number;
  forceRefresh?: boolean;
}

export interface TtlCacheStats {
  hits: number;
  staleHits: number;
  misses: number;
  evictions: number;
  deduped: number;
  size: number;
}

interface CacheEntry<V> {
  value: V;
  expiresAt: number;
  staleUntil: number;
}

export class TtlCache<K, V> {
  private readonly entries = new Map<K, CacheEntry<V>>();
  private readonly inflight = new Map<K, Promise<V>>();
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private readonly defaultSwrMs: number;
  private hits = 0;
  private staleHits = 0;
  private misses = 0;
  private evictions = 0;
  private deduped = 0;

  constructor(options: TtlCacheOptions) {
    this.maxEntries = Math.max(1, options.maxEntries);
    this.defaultTtlMs = Math.max(0, options.ttlMs);
    this.defaultSwrMs = Math.max(0, options.staleWhileRevalidateMs ?? 0);
  }

  get(key: K, now = Date.now()): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }

    if (now > entry.staleUntil) {
      this.entries.delete(key);
      this.misses++;
      return undefined;
    }

    // Refresh LRU position.
    this.entries.delete(key);
    this.entries.set(key, entry);

    if (now <= entry.expiresAt) {
      this.hits++;
    } else {
      this.staleHits++;
    }
    return entry.value;
  }

  /** Returns entry metadata without deleting stale entries; useful for SWR checks. */
  peek(key: K, now = Date.now()): { value: V; isStale: boolean } | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (now > entry.staleUntil) {
      this.entries.delete(key);
      return undefined;
    }
    return { value: entry.value, isStale: now > entry.expiresAt };
  }

  set(
    key: K,
    value: V,
    ttlMs = this.defaultTtlMs,
    staleWhileRevalidateMs = this.defaultSwrMs,
    now = Date.now(),
  ): void {
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, {
      value,
      expiresAt: now + Math.max(0, ttlMs),
      staleUntil: now + Math.max(0, ttlMs) + Math.max(0, staleWhileRevalidateMs),
    });

    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
      this.evictions++;
    }
  }

  async getOrLoad(
    key: K,
    loader: () => Promise<V>,
    options: TtlCacheLoadOptions = {},
  ): Promise<V> {
    const now = Date.now();
    const ttlMs = options.ttlMs ?? this.defaultTtlMs;
    const swrMs = options.staleWhileRevalidateMs ?? this.defaultSwrMs;

    if (!options.forceRefresh) {
      const existing = this.peek(key, now);
      if (existing) {
        // Touch LRU order.
        const entry = this.entries.get(key)!;
        this.entries.delete(key);
        this.entries.set(key, entry);

        if (!existing.isStale) {
          this.hits++;
          return existing.value;
        }

        // Serve stale immediately and kick off a single background refresh.
        this.staleHits++;
        if (!this.inflight.has(key)) {
          const bg = this.runLoader(key, loader, ttlMs, swrMs);
          bg.catch(() => {
            // Keep stale value on background refresh errors.
          });
        }
        return existing.value;
      }
    }

    const active = this.inflight.get(key);
    if (active) {
      this.deduped++;
      return active;
    }

    this.misses++;
    return this.runLoader(key, loader, ttlMs, swrMs);
  }

  private runLoader(
    key: K,
    loader: () => Promise<V>,
    ttlMs: number,
    swrMs: number,
  ): Promise<V> {
    const promise = (async () => {
      try {
        const value = await loader();
        this.set(key, value, ttlMs, swrMs);
        return value;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, promise);
    return promise;
  }

  delete(key: K): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.inflight.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  stats(): TtlCacheStats {
    return {
      hits: this.hits,
      staleHits: this.staleHits,
      misses: this.misses,
      evictions: this.evictions,
      deduped: this.deduped,
      size: this.entries.size,
    };
  }
}

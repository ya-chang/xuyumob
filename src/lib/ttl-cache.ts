// 批次D 取数缓存：带 TTL + 容量上限（LRU 淘汰）的内存缓存。
// 用途：表情 dataURL 等「可重算、占内存」的派生值——过期/超容只触发重算，
// 不丢用户数据。settings 镜像类写穿缓存（如 PluginSlot）不适用 TTL，勿套。

export interface TtlCacheOptions {
  /** 条目存活毫秒；<=0 表示不过期（仍受容量上限约束） */
  ttlMs: number;
  /** 最大条目数，超出淘汰最久未用；<=0 表示不限 */
  maxEntries: number;
  /** 时钟注入（测试用），默认 Date.now */
  now?: () => number;
}

interface Entry<V> { value: V; at: number }

export class TtlCache<K, V> {
  private map = new Map<K, Entry<V>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(opts: TtlCacheOptions) {
    this.ttlMs = opts.ttlMs;
    this.maxEntries = opts.maxEntries;
    this.now = opts.now ?? Date.now;
  }

  get size(): number { return this.map.size; }

  get(key: K): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (this.ttlMs > 0 && this.now() - e.at >= this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    // LRU：命中刷新新近度
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }

  set(key: K, value: V): void {
    this.map.delete(key);
    this.map.set(key, { value, at: this.now() });
    if (this.maxEntries > 0) {
      while (this.map.size > this.maxEntries) {
        const oldest = this.map.keys().next().value as K;
        this.map.delete(oldest);
      }
    }
  }

  delete(key: K): boolean { return this.map.delete(key); }
  clear(): void { this.map.clear(); }
}

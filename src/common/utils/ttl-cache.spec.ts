import { TtlCache } from './ttl-cache';

describe('TtlCache', () => {
  it('caches values within TTL and expires after TTL', async () => {
    const cache = new TtlCache<number>(50);
    let calls = 0;

    const first = await cache.getOrSet('k1', async () => ++calls);
    const second = await cache.getOrSet('k1', async () => ++calls);

    expect(first).toBe(1);
    expect(second).toBe(1);
    expect(calls).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 70));
    const third = await cache.getOrSet('k1', async () => ++calls);
    expect(third).toBe(2);
    expect(calls).toBe(2);
  });

  it('invalidates by prefix and clears all entries', () => {
    const cache = new TtlCache<string>(1000, 10);
    cache.set('c:1:active', 'a');
    cache.set('c:1:all', 'b');
    cache.set('c:2:active', 'c');

    cache.invalidatePrefix('c:1:');
    expect(cache.get('c:1:active')).toBeUndefined();
    expect(cache.get('c:1:all')).toBeUndefined();
    expect(cache.get('c:2:active')).toBe('c');

    cache.clear();
    expect(cache.size).toBe(0);
  });

  it('evicts oldest entry when maxEntries is reached', () => {
    const cache = new TtlCache<number>(1000, 2);
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3);

    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
  });
});

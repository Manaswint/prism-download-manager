import { beforeEach, expect, it, vi } from 'vitest';

let store: Record<string, unknown> = {};
(globalThis as unknown as { chrome: unknown }).chrome = {
  storage: {
    local: {
      get: async (k: string) => structuredClone({ [k]: store[k] }),
      set: async (v: object) => { await Promise.resolve(); Object.assign(store, structuredClone(v)); },
      remove: async (keys: string[]) => { for (const k of keys) delete store[k]; },
    },
  },
};
const { forgetAll, rememberRoute, rememberSent, routeFor, sentAt } = await import('../src/background/memory');
beforeEach(() => { store = {}; vi.useRealTimers(); });

it('remembers per site how downloads get through, for a month', async () => {
  await Promise.all([rememberRoute('https://www.a.example/x', 'assist'), rememberRoute('https://b.example/', 'direct')]);
  expect(await routeFor('https://a.example/other')).toBe('assist');
  expect(await routeFor('https://b.example/')).toBe('direct');
  vi.useFakeTimers({ now: Date.now() + 31 * 86_400_000, toFake: ['Date'] });
  expect(await routeFor('https://a.example/')).toBeUndefined();
  vi.useRealTimers();
  await rememberRoute('https://a.example/', undefined);
  expect(await routeFor('https://a.example/')).toBeUndefined();
});

it('recognizes a sent video by page and source without storing either', async () => {
  const ref = { page: 'https://a.example/watch?v=1#t=5', title: 'A walk', src: 'https://a.example/get_video/42/?sig=1' };
  await rememberSent(ref);
  expect(await sentAt({ ...ref, page: 'https://a.example/watch?v=1', src: 'https://a.example/get_video/42/?sig=2' })).toBeTypeOf('number');
  expect(await sentAt({ ...ref, src: 'https://a.example/get_video/43/' })).toBeUndefined();
  expect(await sentAt({ ...ref, page: 'https://a.example/watch?v=2' })).toBeUndefined();
  expect(await sentAt({ ...ref, src: 'blob:https://a.example/1' })).toBeUndefined();
  expect(JSON.stringify(store)).not.toMatch(/example|walk/);
  await forgetAll();
  expect(await sentAt(ref)).toBeUndefined();
});

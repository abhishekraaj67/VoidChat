import { describe, it, expect } from 'vitest';
import { ensureDataEpoch, DATA_EPOCH } from '../worker/data-epoch.ts';
import { fakeState } from './do-fake.ts';

describe('data epoch wipe (fresh start 2026-12-19)', () => {
  it('wipes pre-epoch storage and stamps the epoch', async () => {
    const { state, map } = fakeState();
    map.set('user:abhishek', { username: 'abhishek' });
    map.set('group:G1', { id: 'G1' });
    await ensureDataEpoch(state.storage as never);
    expect([...map.keys()]).toEqual(['__data_epoch']);
    expect(map.get('__data_epoch')).toBe(DATA_EPOCH);
  });

  it('keeps data written after the epoch stamp', async () => {
    const { state, map } = fakeState();
    await ensureDataEpoch(state.storage as never);
    map.set('user:newuser', { username: 'newuser' });
    await ensureDataEpoch(state.storage as never);
    expect(map.get('user:newuser')).toEqual({ username: 'newuser' });
  });
});

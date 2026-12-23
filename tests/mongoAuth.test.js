import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  deserializeAuthValue,
  serializeAuthValue,
  useMongoAuthState,
} from '../src/bot/mongoAuthState.js';

function createInMemoryAuthModel() {
  const store = new Map();
  const keyOf = (sessionId, key) => `${sessionId}::${key}`;

  return {
    store,
    findOne({ sessionId, key }) {
      const value = store.get(keyOf(sessionId, key));
      return {
        select() { return this; },
        async lean() {
          return value !== undefined ? { key, value } : null;
        },
      };
    },
    async findOneAndUpdate({ sessionId, key }, update) {
      store.set(keyOf(sessionId, key), update.$set.value);
    },
    async deleteMany({ sessionId }) {
      for (const k of [...store.keys()]) {
        if (k.startsWith(`${sessionId}::`)) store.delete(k);
      }
    },
    find({ sessionId, key }) {
      const list = key.$in || [];
      const docs = [];
      for (const k of list) {
        const val = store.get(keyOf(sessionId, k));
        if (val !== undefined) docs.push({ key: k, value: val });
      }
      return {
        select() { return this; },
        async lean() {
          return docs;
        },
      };
    },
    async bulkWrite(ops) {
      for (const op of ops) {
        if (op.updateOne) {
          const { sessionId, key } = op.updateOne.filter;
          store.set(keyOf(sessionId, key), op.updateOne.update.$set.value);
        } else if (op.deleteOne) {
          const { sessionId, key } = op.deleteOne.filter;
          store.delete(keyOf(sessionId, key));
        }
      }
    },
  };
}

describe('useMongoAuthState', () => {
  it('preserves Buffer/Uint8Array binary data across JSON serialization', () => {
    const original = {
      keyPair: {
        public: Buffer.from([1, 2, 3, 255]),
        private: new Uint8Array([10, 20, 30, 40]),
      },
      label: 'edgeexa',
    };
    const revived = deserializeAuthValue(serializeAuthValue(original));
    assert.deepEqual(Buffer.from(revived.keyPair.public), Buffer.from([1, 2, 3, 255]));
    assert.deepEqual(Buffer.from(revived.keyPair.private), Buffer.from([10, 20, 30, 40]));
    assert.equal(revived.label, 'edgeexa');
  });

  it('initializes, persists creds, batch-sets/gets/deletes Signal keys, and clears cleanly', async () => {
    const model = createInMemoryAuthModel();
    const auth = await useMongoAuthState({ sessionId: 'test', model });

    assert.ok(auth.state.creds.registrationId);
    await auth.saveCreds();

    // Re-open simulating a fresh Render container restart
    const reloaded = await useMongoAuthState({ sessionId: 'test', model });
    assert.equal(reloaded.state.creds.registrationId, auth.state.creds.registrationId);

    // Save keys including dotted Signal session key
    await reloaded.state.keys.set({
      session: {
        '918299630937.0': { data: Buffer.from([9, 8, 7]) },
      },
      'pre-key': {
        '1': { public: Buffer.from([4, 5, 6]) },
        '2': { public: Buffer.from([7, 8, 9]) },
      },
    });

    const fetchedSessions = await reloaded.state.keys.get('session', ['918299630937.0', 'missing']);
    assert.deepEqual(Buffer.from(fetchedSessions['918299630937.0'].data), Buffer.from([9, 8, 7]));
    assert.equal(fetchedSessions.missing, undefined);

    // Delete pre-key 1 by setting null
    await reloaded.state.keys.set({ 'pre-key': { '1': null } });
    const preKeys = await reloaded.state.keys.get('pre-key', ['1', '2']);
    assert.equal(preKeys['1'], undefined);
    assert.deepEqual(Buffer.from(preKeys['2'].public), Buffer.from([7, 8, 9]));

    // Clear on logout removes everything for this sessionId
    await reloaded.clearAuth();
    assert.equal(model.store.size, 0);
  });
});

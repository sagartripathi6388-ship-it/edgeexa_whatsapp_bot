import { BufferJSON, initAuthCreds, proto } from '@whiskeysockets/baileys';
import { WhatsAppAuth } from '../models/WhatsAppAuth.js';

function makeKey(type, id) {
  return `${type}-${id}`;
}

export function serializeAuthValue(value) {
  return JSON.stringify(value, BufferJSON.replacer);
}

export function deserializeAuthValue(raw) {
  if (typeof raw !== 'string') return null;
  return JSON.parse(raw, BufferJSON.reviver);
}

/**
 * MongoDB-backed Baileys auth state adapter (survives ephemeral disks like Render Free).
 * Uses Baileys' BufferJSON serializer to preserve Uint8Array/Buffer keys and avoid
 * MongoDB forbidden dot/dollar field names.
 *
 * @param {object} [options]
 * @param {string} [options.sessionId='default']
 * @param {object} [options.model=WhatsAppAuth] - Injectable Mongoose model for testing
 */
export async function useMongoAuthState({ sessionId = 'default', model = WhatsAppAuth } = {}) {
  const credsDoc = await model.findOne({ sessionId, key: 'creds' }).select('value').lean();
  const creds = credsDoc?.value ? deserializeAuthValue(credsDoc.value) : initAuthCreds();

  const saveCreds = async () => {
    await model.findOneAndUpdate(
      { sessionId, key: 'creds' },
      { $set: { value: serializeAuthValue(creds) } },
      { upsert: true },
    );
  };

  const clearAuth = async () => {
    await model.deleteMany({ sessionId });
  };

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          if (!Array.isArray(ids) || ids.length === 0) {
            return data;
          }

          const dbKeys = ids.map((id) => makeKey(type, id));
          const docs = await model
            .find({ sessionId, key: { $in: dbKeys } })
            .select('key value')
            .lean();

          const byKey = new Map(docs.map((d) => [d.key, d.value]));
          for (const id of ids) {
            const raw = byKey.get(makeKey(type, id));
            if (raw === undefined) continue;
            let value = deserializeAuthValue(raw);
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }
          return data;
        },

        set: async (data) => {
          const ops = [];
          for (const category of Object.keys(data || {})) {
            const entries = data[category] || {};
            for (const id of Object.keys(entries)) {
              const value = entries[id];
              const key = makeKey(category, id);
              if (value !== null && value !== undefined) {
                ops.push({
                  updateOne: {
                    filter: { sessionId, key },
                    update: { $set: { sessionId, key, value: serializeAuthValue(value) } },
                    upsert: true,
                  },
                });
              } else {
                ops.push({
                  deleteOne: {
                    filter: { sessionId, key },
                  },
                });
              }
            }
          }

          if (ops.length > 0) {
            await model.bulkWrite(ops, { ordered: false });
          }
        },
      },
    },
    saveCreds,
    clearAuth,
  };
}

import crypto from 'crypto';
import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
} from '@whiskeysockets/baileys';
import type { AnyBulkWriteOperation, Collection } from 'mongodb';
import {
  deleteAuthBackupFromDb,
  ensureMongoConnection,
  getMongoDb,
  readLegacyAuthBackupsFromDb,
  registerDbHydrationHook,
  resolveMongoUri,
} from './db.ts';
import { logger } from './logger.ts';

export interface MongoAuthDoc {
  _id: string;
  sessionId: string;
  keyName: string;
  valueJson: string;
  updatedAt: Date;
}

export interface SavedSessionMeta {
  sessionId: string;
  registered: boolean;
  meId?: string;
  meName?: string;
}

export interface AutoJoinMarkerState {
  groupCodes: string[];
  channelKeys: string[];
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const COLLECTION_NAME_PATTERN = /^[A-Za-z0-9_]{1,64}$/;
const FORBIDDEN_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const AUTOJOIN_KEY_NAME = 'meta_autojoined';

function resolveAuthCollectionName(): string {
  const raw = process.env.MONGODB_AUTH_COLLECTION?.trim() || 'baileys_auth';
  return COLLECTION_NAME_PATTERN.test(raw) ? raw : 'baileys_auth';
}

export function sanitizeSessionId(sessionId: string): string {
  const clean = String(sessionId || '').trim();
  if (!SESSION_ID_PATTERN.test(clean) || FORBIDDEN_NAMES.has(clean)) {
    throw new Error(`Invalid WhatsApp session identifier: "${clean.slice(0, 32)}"`);
  }
  return clean;
}

function normalizeAuthKeyName(raw: string): string {
  const normalized = String(raw || '')
    .trim()
    .replace(/\//g, '__')
    .replace(/:/g, '-');
  if (
    !normalized ||
    normalized.startsWith('$') ||
    FORBIDDEN_NAMES.has(normalized)
  ) {
    throw new Error(`Invalid auth key identifier`);
  }
  return normalized;
}

function buildDocId(sessionId: string, keyName: string): string {
  return `${sessionId}:${keyName}`;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

// Per-session cache: sessionId -> Map<keyName, serializedJson>
const sessionKeyCaches = new Map<string, Map<string, string>>();
const sessionCredsMetaCache = new Map<string, SavedSessionMeta>();
const sessionHydratedFromMongo = new Set<string>();
const dirtyAuthKeys = new Map<string, Set<string>>();
const sessionLocks = new Map<string, Promise<unknown>>();
const sessionGenerations = new Map<string, number>();
const pendingAuthOps = new Set<Promise<unknown>>();

let warnedMemoryFallback = false;
let indexedDbRef: object | null = null;
let testCollectionOverride: Collection<MongoAuthDoc> | null = null;
let lastMongoConnectFailAt = 0;
let runtimeSuperseded = false;
const RUNTIME_INSTANCE_ID = crypto.randomUUID();
const RUNTIME_LEASE_DOC_ID = 'system:runtime_lease';

const dirtyFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();
const MONGO_OP_TIMEOUT_MS = 6_000;
const MONGO_HYDRATE_TIMEOUT_MS = 8_000;
const MONGO_FAIL_COOLDOWN_MS = 15_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function trackPendingOp<T>(promise: Promise<T>): Promise<T> {
  pendingAuthOps.add(promise);
  return promise.finally(() => {
    pendingAuthOps.delete(promise);
  });
}

function withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const prev = sessionLocks.get(sessionId) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  sessionLocks.set(sessionId, tail);
  void tail.finally(() => {
    if (sessionLocks.get(sessionId) === tail) {
      sessionLocks.delete(sessionId);
    }
  });
  return trackPendingOp(next);
}

function getOrCreateSessionCache(sessionId: string): Map<string, string> {
  let cache = sessionKeyCaches.get(sessionId);
  if (!cache) {
    cache = new Map<string, string>();
    sessionKeyCaches.set(sessionId, cache);
  }
  return cache;
}

function markDirtyKey(sessionId: string, keyName: string): void {
  let set = dirtyAuthKeys.get(sessionId);
  if (!set) {
    set = new Set<string>();
    dirtyAuthKeys.set(sessionId, set);
  }
  set.add(keyName);
}

function clearDirtyKey(sessionId: string, keyName: string): void {
  const set = dirtyAuthKeys.get(sessionId);
  if (!set) return;
  set.delete(keyName);
  if (set.size === 0) {
    dirtyAuthKeys.delete(sessionId);
  }
}

function updateCredsMetaFromSerialized(sessionId: string, rawCredsJson: string | undefined): void {
  if (!rawCredsJson) {
    sessionCredsMetaCache.delete(sessionId);
    return;
  }
  try {
    const parsed = JSON.parse(rawCredsJson) as {
      registered?: boolean;
      me?: { id?: string; name?: string };
    };
    sessionCredsMetaCache.set(sessionId, {
      sessionId,
      registered: Boolean(parsed?.registered),
      meId: parsed?.me?.id,
      meName: parsed?.me?.name,
    });
  } catch {
    // Ignore malformed creds JSON
  }
}

async function getMongoAuthCollection(): Promise<Collection<MongoAuthDoc> | null> {
  if (testCollectionOverride) {
    return testCollectionOverride;
  }

  let db = getMongoDb();
  if (!db && resolveMongoUri()) {
    if (Date.now() - lastMongoConnectFailAt < MONGO_FAIL_COOLDOWN_MS) {
      return null;
    }
    db = await withTimeout(
      ensureMongoConnection({ silentOnFailure: true }),
      MONGO_OP_TIMEOUT_MS,
      'MongoDB auth connect'
    ).catch(() => null);
    if (!db) {
      lastMongoConnectFailAt = Date.now();
    } else {
      lastMongoConnectFailAt = 0;
    }
  }
  if (!db) return null;

  const col = db.collection<MongoAuthDoc>(resolveAuthCollectionName());
  if (indexedDbRef !== db) {
    indexedDbRef = db;
    await withTimeout(
      Promise.all([
        col.createIndex({ sessionId: 1, keyName: 1 }, { unique: true }),
        col.createIndex({ keyName: 1 }),
      ]),
      MONGO_OP_TIMEOUT_MS,
      'MongoDB auth index creation'
    ).catch((err) => {
      indexedDbRef = null;
      logger.warn('database', `Failed to ensure MongoDB auth indexes: ${(err as Error).message}`);
    });
  }
  return col;
}

export function getRuntimeInstanceId(): string {
  return RUNTIME_INSTANCE_ID;
}

export function isRuntimeSuperseded(): boolean {
  return runtimeSuperseded;
}

export async function claimRuntimeDeploymentLease(): Promise<{
  supersededPrevious: boolean;
  hasMongoLease: boolean;
}> {
  runtimeSuperseded = false;
  const col = await getMongoAuthCollection().catch(() => null);
  if (!col) {
    return { supersededPrevious: false, hasMongoLease: false };
  }

  let supersededPrevious = false;
  const nowMs = Date.now();
  try {
    const existing = await withTimeout(
      col.findOne({ _id: RUNTIME_LEASE_DOC_ID }),
      3000,
      'MongoDB read runtime lease'
    );
    if (existing?.valueJson) {
      const parsed = JSON.parse(existing.valueJson) as {
        instanceId?: string;
        heartbeatAt?: number;
      };
      if (
        parsed?.instanceId &&
        parsed.instanceId !== RUNTIME_INSTANCE_ID &&
        typeof parsed.heartbeatAt === 'number' &&
        nowMs - parsed.heartbeatAt < 25_000
      ) {
        supersededPrevious = true;
      }
    }

    await withTimeout(
      col.updateOne(
        { _id: RUNTIME_LEASE_DOC_ID },
        {
          $set: {
            _id: RUNTIME_LEASE_DOC_ID,
            sessionId: '__system__',
            keyName: 'runtime_lease',
            valueJson: JSON.stringify({
              instanceId: RUNTIME_INSTANCE_ID,
              heartbeatAt: nowMs,
            }),
            updatedAt: new Date(),
          },
        },
        { upsert: true }
      ),
      3000,
      'MongoDB claim runtime lease'
    );
    return { supersededPrevious, hasMongoLease: true };
  } catch {
    return { supersededPrevious: false, hasMongoLease: false };
  }
}

export async function checkAndRenewRuntimeDeploymentLease(): Promise<boolean> {
  if (runtimeSuperseded) return false;
  const col = await getMongoAuthCollection().catch(() => null);
  if (!col) return true;

  try {
    const existing = await withTimeout(
      col.findOne({ _id: RUNTIME_LEASE_DOC_ID }),
      2500,
      'MongoDB check runtime lease'
    );
    if (existing?.valueJson) {
      const parsed = JSON.parse(existing.valueJson) as {
        instanceId?: string;
      };
      if (parsed?.instanceId && parsed.instanceId !== RUNTIME_INSTANCE_ID) {
        runtimeSuperseded = true;
        return false;
      }
    }

    await withTimeout(
      col.updateOne(
        { _id: RUNTIME_LEASE_DOC_ID },
        {
          $set: {
            _id: RUNTIME_LEASE_DOC_ID,
            sessionId: '__system__',
            keyName: 'runtime_lease',
            valueJson: JSON.stringify({
              instanceId: RUNTIME_INSTANCE_ID,
              heartbeatAt: Date.now(),
            }),
            updatedAt: new Date(),
          },
        },
        { upsert: true }
      ),
      2500,
      'MongoDB renew runtime lease'
    );
    return true;
  } catch {
    return !runtimeSuperseded;
  }
}

function scheduleDirtyAuthFlush(sessionId: string): void {
  if (dirtyFlushTimers.has(sessionId)) return;
  const timer = setTimeout(() => {
    dirtyFlushTimers.delete(sessionId);
    void (async () => {
      const col = await getMongoAuthCollection().catch(() => null);
      if (!col) {
        if ((dirtyAuthKeys.get(sessionId)?.size || 0) > 0) {
          scheduleDirtyAuthFlush(sessionId);
        }
        return;
      }
      await withSessionLock(sessionId, async () => {
        await flushDirtyKeysForSession(sessionId, col).catch((err) => {
          logger.warn('database', `Deferred auth flush retry failed for ${sessionId}: ${(err as Error).message}`);
          if ((dirtyAuthKeys.get(sessionId)?.size || 0) > 0) {
            scheduleDirtyAuthFlush(sessionId);
          }
        });
      }).catch(() => {});
    })();
  }, 10_000);
  if (typeof timer.unref === 'function') timer.unref();
  dirtyFlushTimers.set(sessionId, timer);
}

async function flushDirtyKeysForSession(
  sessionId: string,
  col: Collection<MongoAuthDoc>
): Promise<void> {
  const dirty = dirtyAuthKeys.get(sessionId);
  if (!dirty || dirty.size === 0) return;

  const cache = getOrCreateSessionCache(sessionId);
  const ops: AnyBulkWriteOperation<MongoAuthDoc>[] = [];
  const now = new Date();

  for (const keyName of dirty) {
    const val = cache.get(keyName);
    const _id = buildDocId(sessionId, keyName);
    if (typeof val === 'string') {
      ops.push({
        updateOne: {
          filter: { _id },
          update: {
            $set: {
              _id,
              sessionId,
              keyName,
              valueJson: val,
              updatedAt: now,
            },
          },
          upsert: true,
        },
      });
    } else {
      ops.push({
        deleteOne: {
          filter: { _id },
        },
      });
    }
  }

  if (ops.length > 0) {
    await withTimeout(
      col.bulkWrite(ops, { ordered: false }),
      MONGO_OP_TIMEOUT_MS,
      `MongoDB dirty auth bulkWrite (${sessionId})`
    );
  }
  dirtyAuthKeys.delete(sessionId);
}

async function importLegacyFilesToMongo(
  sessionId: string,
  files: Record<string, string>,
  col: Collection<MongoAuthDoc> | null
): Promise<boolean> {
  if (!files['creds.json']) return false;
  const cache = getOrCreateSessionCache(sessionId);
  const ops: AnyBulkWriteOperation<MongoAuthDoc>[] = [];
  const now = new Date();

  for (const [fileName, fileContent] of Object.entries(files)) {
    if (!fileName.endsWith('.json') || typeof fileContent !== 'string' || !fileContent) continue;
    const rawKey = fileName.slice(0, -'.json'.length);
    let keyName: string;
    try {
      keyName = normalizeAuthKeyName(rawKey);
    } catch {
      continue;
    }
    cache.set(keyName, fileContent);
    if (keyName === 'creds') {
      updateCredsMetaFromSerialized(sessionId, fileContent);
    }
    if (col) {
      const _id = buildDocId(sessionId, keyName);
      ops.push({
        updateOne: {
          filter: { _id },
          update: {
            $set: {
              _id,
              sessionId,
              keyName,
              valueJson: fileContent,
              updatedAt: now,
            },
          },
          upsert: true,
        },
      });
    }
  }

  if (col && ops.length > 0) {
    await col.bulkWrite(ops, { ordered: false });
  }
  return cache.has('creds');
}

async function hydrateSingleSessionLocked(
  cleanId: string,
  col: Collection<MongoAuthDoc> | null
): Promise<Map<string, string>> {
  const cache = getOrCreateSessionCache(cleanId);

  if (col) {
    try {
      await flushDirtyKeysForSession(cleanId, col).catch((err) => {
        logger.warn('database', `Pending MongoDB auth flush failed for ${cleanId}: ${(err as Error).message}`);
      });

      const docs = await withTimeout(
        col.find({ sessionId: cleanId }).toArray(),
        MONGO_HYDRATE_TIMEOUT_MS,
        `MongoDB auth hydrate (${cleanId})`
      );
      for (const doc of docs) {
        if (!doc?.keyName || typeof doc.valueJson !== 'string') continue;
        cache.set(doc.keyName, doc.valueJson);
        if (doc.keyName === 'creds') {
          updateCredsMetaFromSerialized(cleanId, doc.valueJson);
        }
      }

      if (!cache.has('creds')) {
        const legacyList = await withTimeout(
          readLegacyAuthBackupsFromDb(),
          MONGO_OP_TIMEOUT_MS,
          `Legacy auth backup read (${cleanId})`
        ).catch(() => []);
        const match = legacyList.find((entry) => entry.sessionId === cleanId);
        if (match) {
          const imported = await importLegacyFilesToMongo(cleanId, match.files, col);
          if (imported) {
            logger.info('database', `Migrated legacy backup for session "${cleanId}" into MongoDB.`);
          }
        }
      }

      sessionHydratedFromMongo.add(cleanId);
    } catch (err) {
      logger.warn(
        'database',
        `MongoDB session hydrate timed out/failed for "${cleanId}" (${(err as Error).message}); continuing with cached keys.`
      );
    }
  } else if (!resolveMongoUri() && !warnedMemoryFallback) {
    warnedMemoryFallback = true;
    logger.warn(
      'database',
      'MONGODB_URI not set — WhatsApp auth & session state kept strictly in memory (no local files).'
    );
  }

  return cache;
}

export async function hydrateMongoAuthRegistry(): Promise<{
  totalSessions: number;
  migratedLegacy: number;
}> {
  const col = await getMongoAuthCollection();
  if (!col) {
    return {
      totalSessions: sessionCredsMetaCache.size,
      migratedLegacy: 0,
    };
  }

  // Flush any keys written in memory before MongoDB became ready
  for (const sid of Array.from(dirtyAuthKeys.keys())) {
    await withSessionLock(sid, () => flushDirtyKeysForSession(sid, col)).catch(() => {});
  }

  const credsDocs = await col
    .find({ keyName: 'creds' }, { projection: { _id: 0, sessionId: 1, valueJson: 1 } })
    .toArray();

  const knownIds = new Set<string>();
  for (const doc of credsDocs) {
    let cleanId: string;
    try {
      cleanId = sanitizeSessionId(doc.sessionId);
    } catch {
      continue;
    }
    knownIds.add(cleanId);
    const cache = getOrCreateSessionCache(cleanId);
    if (typeof doc.valueJson === 'string') {
      cache.set('creds', doc.valueJson);
      updateCredsMetaFromSerialized(cleanId, doc.valueJson);
    }
  }

  // Migrate any legacy fkmd_store `auth_backup:*` sessions directly into MongoDB `baileys_auth`
  let migratedLegacy = 0;
  const legacyBackups = await readLegacyAuthBackupsFromDb();
  for (const legacy of legacyBackups) {
    let cleanId: string;
    try {
      cleanId = sanitizeSessionId(legacy.sessionId);
    } catch {
      continue;
    }
    if (knownIds.has(cleanId)) continue;
    const imported = await withSessionLock(cleanId, () =>
      importLegacyFilesToMongo(cleanId, legacy.files, col)
    );
    if (imported) {
      knownIds.add(cleanId);
      migratedLegacy += 1;
    }
  }

  if (migratedLegacy > 0) {
    logger.info(
      'database',
      `Migrated ${migratedLegacy} legacy MongoDB session backup(s) into "${resolveAuthCollectionName()}".`
    );
  }

  return {
    totalSessions: knownIds.size,
    migratedLegacy,
  };
}

registerDbHydrationHook(() => {
  void hydrateMongoAuthRegistry().catch((err) => {
    logger.warn('database', `MongoDB auth registry sync failed: ${(err as Error).message}`);
  });
});

export function hasSavedSessionAuth(sessionId: string): boolean {
  try {
    const cleanId = sanitizeSessionId(sessionId);
    return Boolean(sessionCredsMetaCache.get(cleanId)?.registered);
  } catch {
    return false;
  }
}

export async function hasSavedSessionAuthAsync(sessionId: string): Promise<boolean> {
  let cleanId: string;
  try {
    cleanId = sanitizeSessionId(sessionId);
  } catch {
    return false;
  }

  const cachedMeta = sessionCredsMetaCache.get(cleanId);
  if (cachedMeta) {
    return Boolean(cachedMeta.registered);
  }

  const col = await getMongoAuthCollection();
  if (!col) return false;

  const doc = await col.findOne({ _id: buildDocId(cleanId, 'creds') });
  if (!doc || typeof doc.valueJson !== 'string') return false;

  getOrCreateSessionCache(cleanId).set('creds', doc.valueJson);
  updateCredsMetaFromSerialized(cleanId, doc.valueJson);
  return Boolean(sessionCredsMetaCache.get(cleanId)?.registered);
}

export function getSavedSessionMeta(sessionId: string): SavedSessionMeta | null {
  try {
    const cleanId = sanitizeSessionId(sessionId);
    return sessionCredsMetaCache.get(cleanId) || null;
  } catch {
    return null;
  }
}

export function listSavedSessionIds(options?: { registeredOnly?: boolean }): string[] {
  const registeredOnly = options?.registeredOnly ?? false;
  const ids: string[] = [];
  for (const [sid, meta] of sessionCredsMetaCache.entries()) {
    if (registeredOnly && !meta.registered) continue;
    ids.push(sid);
  }
  return ids.sort();
}

export async function clearSessionAuth(sessionId: string): Promise<void> {
  const cleanId = sanitizeSessionId(sessionId);
  const nextGen = (sessionGenerations.get(cleanId) || 0) + 1;
  sessionGenerations.set(cleanId, nextGen);

  await withSessionLock(cleanId, async () => {
    sessionKeyCaches.delete(cleanId);
    sessionCredsMetaCache.delete(cleanId);
    sessionHydratedFromMongo.delete(cleanId);
    dirtyAuthKeys.delete(cleanId);

    const col = await getMongoAuthCollection();
    if (col) {
      await col.deleteMany({ sessionId: cleanId });
    }
    deleteAuthBackupFromDb(cleanId);
  });
}

export async function readAutoJoinMarkerFromDb(sessionId: string): Promise<AutoJoinMarkerState> {
  const cleanId = sanitizeSessionId(sessionId);
  const cache = getOrCreateSessionCache(cleanId);
  let raw = cache.get(AUTOJOIN_KEY_NAME);

  if (!raw && !sessionHydratedFromMongo.has(cleanId)) {
    const col = await getMongoAuthCollection();
    if (col) {
      const doc = await col.findOne({ _id: buildDocId(cleanId, AUTOJOIN_KEY_NAME) });
      if (doc && typeof doc.valueJson === 'string') {
        raw = doc.valueJson;
        cache.set(AUTOJOIN_KEY_NAME, raw);
      }
    }
  }

  if (!raw) return { groupCodes: [], channelKeys: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<AutoJoinMarkerState>;
    return {
      groupCodes: Array.isArray(parsed.groupCodes) ? parsed.groupCodes : [],
      channelKeys: Array.isArray(parsed.channelKeys) ? parsed.channelKeys : [],
    };
  } catch {
    return { groupCodes: [], channelKeys: [] };
  }
}

export async function writeAutoJoinMarkerToDb(
  sessionId: string,
  state: AutoJoinMarkerState
): Promise<void> {
  const cleanId = sanitizeSessionId(sessionId);
  const serialized = JSON.stringify({
    groupCodes: Array.isArray(state.groupCodes) ? state.groupCodes : [],
    channelKeys: Array.isArray(state.channelKeys) ? state.channelKeys : [],
  });

  await withSessionLock(cleanId, async () => {
    const cache = getOrCreateSessionCache(cleanId);
    cache.set(AUTOJOIN_KEY_NAME, serialized);

    const col = await getMongoAuthCollection();
    if (col) {
      const _id = buildDocId(cleanId, AUTOJOIN_KEY_NAME);
      try {
        await col.updateOne(
          { _id },
          {
            $set: {
              _id,
              sessionId: cleanId,
              keyName: AUTOJOIN_KEY_NAME,
              valueJson: serialized,
              updatedAt: new Date(),
            },
          },
          { upsert: true }
        );
        clearDirtyKey(cleanId, AUTOJOIN_KEY_NAME);
      } catch (err) {
        markDirtyKey(cleanId, AUTOJOIN_KEY_NAME);
        logger.warn('database', `MongoDB auto-join save deferred for ${cleanId}: ${(err as Error).message}`);
      }
    } else {
      markDirtyKey(cleanId, AUTOJOIN_KEY_NAME);
    }
  });
}

export async function flushMongoAuthWrites(timeoutMs = 2000): Promise<void> {
  const pending = Array.from(pendingAuthOps);
  if (pending.length === 0) return;
  await Promise.race([
    Promise.allSettled(pending),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

export async function useMongoAuthState(sessionId: string): Promise<{
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
}> {
  const cleanId = sanitizeSessionId(sessionId);
  const activeGeneration = sessionGenerations.get(cleanId) || 0;

  const col = await getMongoAuthCollection();
  const cache = await withSessionLock(cleanId, () => hydrateSingleSessionLocked(cleanId, col));

  let creds: AuthenticationCreds;
  const rawCreds = cache.get('creds');
  if (rawCreds) {
    try {
      creds = JSON.parse(rawCreds, BufferJSON.reviver) as AuthenticationCreds;
    } catch {
      creds = initAuthCreds();
    }
  } else {
    creds = initAuthCreds();
  }

  if (creds.registered) {
    sessionCredsMetaCache.set(cleanId, {
      sessionId: cleanId,
      registered: true,
      meId: creds.me?.id,
      meName: creds.me?.name,
    });
  }

  const saveCreds = async (): Promise<void> => {
    await withSessionLock(cleanId, async () => {
      if ((sessionGenerations.get(cleanId) || 0) !== activeGeneration) {
        return;
      }
      const serialized = JSON.stringify(creds, BufferJSON.replacer);
      const currentCache = getOrCreateSessionCache(cleanId);
      currentCache.set('creds', serialized);
      updateCredsMetaFromSerialized(cleanId, serialized);

      const liveCol = await getMongoAuthCollection().catch(() => null);
      if (liveCol) {
        const _id = buildDocId(cleanId, 'creds');
        try {
          await withTimeout(
            liveCol.updateOne(
              { _id },
              {
                $set: {
                  _id,
                  sessionId: cleanId,
                  keyName: 'creds',
                  valueJson: serialized,
                  updatedAt: new Date(),
                },
              },
              { upsert: true }
            ),
            MONGO_OP_TIMEOUT_MS,
            `MongoDB creds save (${cleanId})`
          );
          clearDirtyKey(cleanId, 'creds');
        } catch (err) {
          markDirtyKey(cleanId, 'creds');
          scheduleDirtyAuthFlush(cleanId);
          logger.warn('database', `MongoDB creds save deferred for ${cleanId}: ${(err as Error).message}`);
        }
      } else {
        markDirtyKey(cleanId, 'creds');
        scheduleDirtyAuthFlush(cleanId);
      }
    });
  };

  const keys: AuthenticationState['keys'] = {
    get: async <T extends keyof SignalDataTypeMap>(
      type: T,
      ids: string[]
    ): Promise<{ [id: string]: SignalDataTypeMap[T] }> => {
      const data: { [id: string]: SignalDataTypeMap[T] } = {};
      if (!Array.isArray(ids) || ids.length === 0) return data;

      let currentCache = getOrCreateSessionCache(cleanId);
      if (!sessionHydratedFromMongo.has(cleanId)) {
        const liveCol = await getMongoAuthCollection().catch(() => null);
        if (liveCol) {
          currentCache = await withSessionLock(cleanId, () =>
            hydrateSingleSessionLocked(cleanId, liveCol)
          ).catch(() => currentCache);
        }
      }

      for (const id of ids) {
        const keyName = normalizeAuthKeyName(`${String(type)}-${String(id)}`);
        const raw = currentCache.get(keyName);
        if (!raw) continue;

        try {
          let value = JSON.parse(raw, BufferJSON.reviver) as unknown;
          if (type === 'app-state-sync-key' && isPlainObject(value)) {
            value = proto.Message.AppStateSyncKeyData.fromObject(value);
          }
          data[id] = value as SignalDataTypeMap[T];
        } catch {
          // Skip corrupted key JSON
        }
      }

      return data;
    },

    set: async (data: SignalDataSet): Promise<void> => {
      await withSessionLock(cleanId, async () => {
        if ((sessionGenerations.get(cleanId) || 0) !== activeGeneration) {
          return;
        }

        const currentCache = getOrCreateSessionCache(cleanId);
        const liveCol = await getMongoAuthCollection().catch(() => null);
        const ops: AnyBulkWriteOperation<MongoAuthDoc>[] = [];
        const mutatedKeys: Array<{ keyName: string; present: boolean }> = [];
        const now = new Date();

        for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
          const categoryMap = data[category];
          if (!categoryMap) continue;

          for (const id of Object.keys(categoryMap)) {
            const value = categoryMap[id];
            const keyName = normalizeAuthKeyName(`${String(category)}-${String(id)}`);
            const _id = buildDocId(cleanId, keyName);

            if (value) {
              const serialized = JSON.stringify(value, BufferJSON.replacer);
              currentCache.set(keyName, serialized);
              mutatedKeys.push({ keyName, present: true });
              if (liveCol) {
                ops.push({
                  updateOne: {
                    filter: { _id },
                    update: {
                      $set: {
                        _id,
                        sessionId: cleanId,
                        keyName,
                        valueJson: serialized,
                        updatedAt: now,
                      },
                    },
                    upsert: true,
                  },
                });
              }
            } else {
              currentCache.delete(keyName);
              mutatedKeys.push({ keyName, present: false });
              if (liveCol) {
                ops.push({
                  deleteOne: {
                    filter: { _id },
                  },
                });
              }
            }
          }
        }

        if (liveCol) {
          try {
            if (ops.length > 0) {
              await withTimeout(
                liveCol.bulkWrite(ops, { ordered: false }),
                MONGO_OP_TIMEOUT_MS,
                `MongoDB key batch save (${cleanId})`
              );
            }
            for (const item of mutatedKeys) {
              clearDirtyKey(cleanId, item.keyName);
            }
          } catch (err) {
            for (const item of mutatedKeys) {
              markDirtyKey(cleanId, item.keyName);
            }
            scheduleDirtyAuthFlush(cleanId);
            logger.warn('database', `MongoDB key batch save deferred for ${cleanId}: ${(err as Error).message}`);
          }
        } else {
          for (const item of mutatedKeys) {
            markDirtyKey(cleanId, item.keyName);
          }
          scheduleDirtyAuthFlush(cleanId);
        }
      });
    },
  };

  return {
    state: {
      creds,
      keys,
    },
    saveCreds,
  };
}

export function __setMongoAuthTestHarness(options: {
  collection?: Collection<MongoAuthDoc> | null;
  resetMemory?: boolean;
}): void {
  if ('collection' in options) {
    testCollectionOverride = options.collection ?? null;
    indexedDbRef = null;
  }
  if (options.resetMemory) {
    sessionKeyCaches.clear();
    sessionCredsMetaCache.clear();
    sessionHydratedFromMongo.clear();
    dirtyAuthKeys.clear();
    sessionLocks.clear();
    sessionGenerations.clear();
    warnedMemoryFallback = false;
  }
}

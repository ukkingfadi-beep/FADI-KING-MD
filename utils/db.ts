import fs from 'fs';
import path from 'path';
import tls from 'tls';
import { DatabaseSync } from 'node:sqlite';
import { MongoClient, type Collection } from 'mongodb';
import { Pool } from 'pg';
import { logger } from './logger.ts';

function isWritableDir(dirPath: string): boolean {
  try {
    fs.accessSync(dirPath, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

let cachedPersistentVolumeDir: string | null | undefined;
let cachedDataDir: string | null = null;

export function resolvePersistentVolumeDir(): string | null {
  if (cachedPersistentVolumeDir !== undefined) {
    return cachedPersistentVolumeDir;
  }

  const volumeCandidates = [
    process.env.DATA_DIR?.trim(),
    process.env.RAILWAY_VOLUME_MOUNT_PATH?.trim(),
    fs.existsSync('/data') && isWritableDir('/data') ? '/data' : undefined,
  ].filter((v): v is string => Boolean(v));

  for (const dir of volumeCandidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (isWritableDir(dir)) {
        cachedPersistentVolumeDir = path.resolve(dir);
        return cachedPersistentVolumeDir;
      }
    } catch {
      // Try next volume candidate
    }
  }

  cachedPersistentVolumeDir = null;
  return null;
}

export function resolveDataDir(): string {
  if (cachedDataDir) return cachedDataDir;

  const volumeDir = resolvePersistentVolumeDir();
  if (volumeDir) {
    cachedDataDir = volumeDir;
    return cachedDataDir;
  }

  cachedDataDir = path.resolve(process.cwd(), 'database');
  fs.mkdirSync(cachedDataDir, { recursive: true });
  return cachedDataDir;
}

/**
 * Session auth is persisted strictly in MongoDB (`baileys_auth`) — never on local/temp disk directories.
 */
export function resolveSessionDir(): string {
  return resolveMongoUri() ? 'mongodb://baileys_auth' : 'memory://baileys_auth';
}

interface FkmdStoreDoc {
  store_key: string;
  payload: unknown;
  updated_at: Date;
}

let sqliteDb: DatabaseSync | null = null;
let pgPool: Pool | null = null;
let pgReady = false;
let mongoClient: MongoClient | null = null;
let mongoDb: ReturnType<MongoClient['db']> | null = null;
let mongoCollection: Collection<FkmdStoreDoc> | null = null;
let mongoReady = false;
let mongoLastError: string | null = null;
let mongoReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let mongoConnectInFlight: Promise<ReturnType<MongoClient['db']> | null> | null = null;
let dbInitialized = false;

const hydrationHooks: Array<() => void> = [];
const pendingWriteQueue = new Map<string, Promise<void>>();
const dirtyRemoteKeys = new Set<string>();

export function resolveMongoUri(): string {
  const raw = (
    process.env.MONGODB_URI?.trim() ||
    process.env.MONGO_URL?.trim() ||
    process.env.MONGODB_URL?.trim() ||
    process.env.MONGO_PRIVATE_URL?.trim() ||
    process.env.MONGO_PUBLIC_URL?.trim() ||
    ''
  )
    .replace(/^['"]|['"]$/g, '')
    .trim();

  if (!raw || !/^mongodb(\+srv)?:\/\//i.test(raw)) {
    return '';
  }
  return raw;
}

export function getMongoClient(): MongoClient | null {
  return mongoClient && mongoReady ? mongoClient : null;
}

export function getMongoDb(): ReturnType<MongoClient['db']> | null {
  return mongoDb && mongoReady ? mongoDb : null;
}

export function isMongoReady(): boolean {
  return Boolean(mongoDb && mongoReady);
}

function formatMongoConnectError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err || 'Unknown connection failure');
  if (/SSL alert number 80|tlsv1 alert internal error/i.test(msg)) {
    return 'TLS handshake rejected by MongoDB host (SSL alert 80 — verify Atlas Network Access allows 0.0.0.0/0 and URI credentials are valid)';
  }
  if (/ERR_SSL|SSL routines|tlsv1/i.test(msg)) {
    return 'TLS handshake failed with MongoDB host — verify cluster TLS settings and Atlas IP Access List (0.0.0.0/0)';
  }
  if (/auth failed|Authentication failed|bad auth/i.test(msg)) {
    return 'MongoDB authentication failed — verify username/password in MONGODB_URI';
  }
  return msg;
}

async function connectMongoWithFallback(mongoUri: string): Promise<MongoClient> {
  const baseOptions = {
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 8_000,
    connectTimeoutMS: 8_000,
    socketTimeoutMS: 12_000,
    maxIdleTimeMS: 45_000,
    heartbeatFrequencyMS: 10_000,
    waitQueueTimeoutMS: 8_000,
    family: 4 as const,
    autoSelectFamily: false,
  };

  const primaryClient = new MongoClient(mongoUri, baseOptions);
  try {
    await primaryClient.connect();
    return primaryClient;
  } catch (primaryErr) {
    await primaryClient.close().catch(() => {});
    const errMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
    if (!/SSL|TLS|tlsv1|ERR_SSL|alert/i.test(errMsg)) {
      throw primaryErr;
    }

    // Retry with explicit TLS 1.2 secureContext (resolves OpenSSL 3 / Node 22 handshake issues while preserving full cert verification)
    const tls12Client = new MongoClient(mongoUri, {
      ...baseOptions,
      tls: true,
      secureContext: tls.createSecureContext({
        minVersion: 'TLSv1.2',
        maxVersion: 'TLSv1.2',
      }),
    });
    try {
      await tls12Client.connect();
      return tls12Client;
    } catch (tls12Err) {
      await tls12Client.close().catch(() => {});
      throw tls12Err;
    }
  }
}

function getSqliteDb(): DatabaseSync {
  if (sqliteDb) return sqliteDb;
  const dataDir = resolveDataDir();
  const dbPath = path.join(dataDir, 'fadi_bot.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS fkmd_store (
      store_key TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  sqliteDb = db;
  return db;
}

export function registerDbHydrationHook(fn: () => void): void {
  hydrationHooks.push(fn);
}

function notifyHydrationHooks(): void {
  for (const hook of hydrationHooks) {
    try {
      hook();
    } catch {
      // Ignore hook errors
    }
  }
}

function enqueueKeyWrite(key: string, op: () => Promise<void>): void {
  const prev = pendingWriteQueue.get(key) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(op)
    .finally(() => {
      if (pendingWriteQueue.get(key) === next) {
        pendingWriteQueue.delete(key);
      }
    });
  pendingWriteQueue.set(key, next);
}

function writeRemoteKey(key: string, parsedPayload: unknown, serialized: string, onlyIfMissing: boolean): void {
  const cleanKey = String(key);

  if (resolveMongoUri()) {
    enqueueKeyWrite(cleanKey, async () => {
      if (!mongoCollection || !mongoReady) {
        await ensureMongoConnection({ silentOnFailure: true });
      }
      if (!mongoCollection || !mongoReady) return;
      try {
        if (onlyIfMissing) {
          await mongoCollection.updateOne(
            { store_key: cleanKey },
            {
              $setOnInsert: {
                store_key: cleanKey,
                payload: parsedPayload,
                updated_at: new Date(),
              },
            },
            { upsert: true }
          );
        } else {
          await mongoCollection.updateOne(
            { store_key: cleanKey },
            {
              $set: {
                store_key: cleanKey,
                payload: parsedPayload,
                updated_at: new Date(),
              },
            },
            { upsert: true }
          );
        }
      } catch (err) {
        logger.warn('database', `MongoDB write failed for "${cleanKey}": ${(err as Error).message}`);
      }
    });
  }

  if (pgPool && pgReady) {
    enqueueKeyWrite(`pg:${cleanKey}`, async () => {
      if (!pgPool || !pgReady) return;
      try {
        const sql = onlyIfMissing
          ? `INSERT INTO fkmd_store (store_key, payload, updated_at)
             VALUES ($1, $2::jsonb, NOW())
             ON CONFLICT(store_key) DO NOTHING`
          : `INSERT INTO fkmd_store (store_key, payload, updated_at)
             VALUES ($1, $2::jsonb, NOW())
             ON CONFLICT(store_key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`;
        await pgPool.query(sql, [cleanKey, serialized]);
      } catch (err) {
        logger.warn('database', `PostgreSQL sync failed for "${cleanKey}": ${(err as Error).message}`);
      }
    });
  }
}

export function dbGetSync<T>(key: string): T | null {
  try {
    const db = getSqliteDb();
    const row = db
      .prepare('SELECT payload FROM fkmd_store WHERE store_key = ?')
      .get(String(key)) as { payload?: string } | undefined;
    if (!row?.payload) return null;
    return JSON.parse(row.payload) as T;
  } catch {
    return null;
  }
}

export function dbSetSync(key: string, value: unknown): void {
  const cleanKey = String(key);
  const serialized = JSON.stringify(value);
  const parsedPayload = JSON.parse(serialized) as unknown;
  const now = new Date().toISOString();

  if (!dbInitialized) {
    dirtyRemoteKeys.add(cleanKey);
  }

  try {
    const db = getSqliteDb();
    db.prepare(
      `INSERT INTO fkmd_store (store_key, payload, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(store_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
    ).run(cleanKey, serialized, now);
  } catch (err) {
    logger.warn('database', `SQLite write failed for key "${cleanKey}": ${(err as Error).message}`);
  }

  writeRemoteKey(cleanKey, parsedPayload, serialized, false);
}

/**
 * Seeds an initial default/fallback value ONLY if no record exists yet locally or in the external database.
 * Existing MongoDB / PostgreSQL / SQLite records are never overwritten.
 */
export function dbSeedSync(key: string, fallbackValue: unknown): void {
  const cleanKey = String(key);
  const serialized = JSON.stringify(fallbackValue);
  const parsedPayload = JSON.parse(serialized) as unknown;
  const now = new Date().toISOString();

  try {
    const db = getSqliteDb();
    db.prepare(
      `INSERT INTO fkmd_store (store_key, payload, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(store_key) DO NOTHING`
    ).run(cleanKey, serialized, now);
  } catch (err) {
    logger.warn('database', `SQLite seed failed for key "${cleanKey}": ${(err as Error).message}`);
  }

  if (dbInitialized) {
    writeRemoteKey(cleanKey, parsedPayload, serialized, true);
  }
}

export function migrateLegacyJsonIfMissing<T>(key: string, legacyFilePath: string): T | null {
  const existing = dbGetSync<T>(key);
  if (existing !== null) return existing;

  if (!fs.existsSync(legacyFilePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(legacyFilePath, 'utf-8')) as T;
    dbSeedSync(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

export function resolveMongoDbName(mongoUri = resolveMongoUri()): string {
  const explicit = process.env.MONGODB_DB_NAME?.trim();
  if (explicit) return explicit;
  try {
    const afterHost = mongoUri.replace(/^mongodb(\+srv)?:\/\/[^/]+/i, '');
    const pathPart = afterHost.split('?')[0]?.replace(/^\/+/, '').trim();
    if (pathPart) return decodeURIComponent(pathPart);
  } catch {
    // Fallback to default database name
  }
  return 'fadi_king_md';
}

async function tryConnectAndHydrateMongo(
  mongoUri: string,
  db: DatabaseSync,
  options?: { silentOnFailure?: boolean }
): Promise<number | null> {
  let client: MongoClient | null = null;
  try {
    client = await connectMongoWithFallback(mongoUri);
    const dbName = resolveMongoDbName(mongoUri);
    const database = client.db(dbName);
    const collection = database.collection<FkmdStoreDoc>('fkmd_store');
    await collection.createIndex({ store_key: 1 }, { unique: true });

    const remoteDocs = await collection
      .find({}, { projection: { _id: 0, store_key: 1, payload: 1 } })
      .toArray();

    const remoteKeys = new Set<string>();
    const upsertLocal = db.prepare(
      `INSERT INTO fkmd_store (store_key, payload, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(store_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
    );

    const now = new Date().toISOString();
    for (const doc of remoteDocs) {
      if (!doc?.store_key) continue;
      const key = String(doc.store_key);
      remoteKeys.add(key);
      if (dirtyRemoteKeys.has(key)) continue;
      upsertLocal.run(key, JSON.stringify(doc.payload), now);
    }

    const localRows = db
      .prepare('SELECT store_key, payload FROM fkmd_store')
      .all() as Array<{ store_key: string; payload: string }>;

    for (const local of localRows) {
      const key = String(local.store_key);
      let parsed: unknown;
      try {
        parsed = JSON.parse(local.payload);
      } catch {
        continue;
      }

      if (dirtyRemoteKeys.has(key)) {
        await collection.updateOne(
          { store_key: key },
          {
            $set: {
              store_key: key,
              payload: parsed,
              updated_at: new Date(),
            },
          },
          { upsert: true }
        );
      } else if (!remoteKeys.has(key)) {
        await collection.updateOne(
          { store_key: key },
          {
            $setOnInsert: {
              store_key: key,
              payload: parsed,
              updated_at: new Date(),
            },
          },
          { upsert: true }
        );
      }
    }

    mongoClient = client;
    mongoDb = database;
    mongoCollection = collection;
    mongoReady = true;
    mongoLastError = null;
    dbInitialized = true;
    dirtyRemoteKeys.clear();
    client.on('topologyClosed', () => {
      if (mongoClient === client) {
        mongoReady = false;
        mongoDb = null;
        mongoCollection = null;
        scheduleMongoReconnect(mongoUri);
      }
    });
    notifyHydrationHooks();
    logger.info(
      'database',
      `Connected to MongoDB (${dbName}) + app state cache (${remoteDocs.length} record(s) hydrated). WhatsApp auth storage: MongoDB "baileys_auth"`
    );
    return remoteDocs.length;
  } catch (err) {
    if (client) {
      await client.close().catch(() => {});
    }
    mongoClient = null;
    mongoDb = null;
    mongoCollection = null;
    mongoReady = false;
    mongoLastError = formatMongoConnectError(err);
    if (!options?.silentOnFailure) {
      logger.warn(
        'database',
        `MongoDB unavailable (${mongoLastError}). Retrying MongoDB connection in background.`
      );
    }
    return null;
  }
}

export async function ensureMongoConnection(options?: {
  silentOnFailure?: boolean;
}): Promise<ReturnType<MongoClient['db']> | null> {
  if (mongoDb && mongoReady) return mongoDb;
  const mongoUri = resolveMongoUri();
  if (!mongoUri) return null;
  if (mongoConnectInFlight) return mongoConnectInFlight;

  mongoConnectInFlight = (async () => {
    await tryConnectAndHydrateMongo(mongoUri, getSqliteDb(), options);
    return mongoDb && mongoReady ? mongoDb : null;
  })().finally(() => {
    mongoConnectInFlight = null;
  });

  return mongoConnectInFlight;
}

function scheduleMongoReconnect(mongoUri: string): void {
  if (mongoReconnectTimer) {
    clearTimeout(mongoReconnectTimer);
    mongoReconnectTimer = null;
  }
  mongoReconnectTimer = setTimeout(() => {
    mongoReconnectTimer = null;
    if (mongoReady) return;
    void tryConnectAndHydrateMongo(mongoUri, getSqliteDb(), {
      silentOnFailure: true,
    }).then((hydrated) => {
      if (hydrated === null && !mongoReady) {
        scheduleMongoReconnect(mongoUri);
      }
    });
  }, 30_000);
  mongoReconnectTimer.unref?.();
}

export async function initDatabase(): Promise<{
  engine: 'mongodb+sqlite' | 'postgres+sqlite' | 'sqlite';
  dataDir: string;
  sessionDir: string;
  persistentVolumeMounted: boolean;
  hydratedKeys: number;
}> {
  const dataDir = resolveDataDir();
  const sessionDir = resolveSessionDir();
  const persistentVolumeMounted = Boolean(resolvePersistentVolumeDir());
  const db = getSqliteDb();

  const mongoUri = resolveMongoUri();
  if (mongoUri) {
    const hydrated = await tryConnectAndHydrateMongo(mongoUri, db);
    if (hydrated !== null) {
      return {
        engine: 'mongodb+sqlite',
        dataDir,
        sessionDir,
        persistentVolumeMounted,
        hydratedKeys: hydrated,
      };
    }
    scheduleMongoReconnect(mongoUri);
  } else {
    logger.warn(
      'database',
      'MONGODB_URI is not configured — WhatsApp sessions will run in memory only and will not survive redeploys until MONGODB_URI is set.'
    );
  }

  const dbUrl = process.env.DATABASE_URL?.trim();
  if (!dbUrl) {
    dbInitialized = true;
    logger.info(
      'database',
      `App store ready (${path.join(dataDir, 'fadi_bot.db')}) | WhatsApp auth mode: ${sessionDir}`
    );
    return {
      engine: 'sqlite',
      dataDir,
      sessionDir,
      persistentVolumeMounted,
      hydratedKeys: 0,
    };
  }

  try {
    const isLocal = /localhost|127\.0\.0\.1/i.test(dbUrl);
    pgPool = new Pool({
      connectionString: dbUrl,
      ssl: isLocal ? false : { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 8_000,
    });

    await pgPool.query(`
      CREATE TABLE IF NOT EXISTS fkmd_store (
        store_key TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const remoteRes = await pgPool.query<{ store_key: string; payload: unknown }>(
      'SELECT store_key, payload FROM fkmd_store'
    );

    const remoteKeys = new Set<string>();
    const upsertLocal = db.prepare(
      `INSERT INTO fkmd_store (store_key, payload, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(store_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
    );

    const now = new Date().toISOString();
    for (const row of remoteRes.rows) {
      remoteKeys.add(row.store_key);
      upsertLocal.run(row.store_key, JSON.stringify(row.payload), now);
    }

    const localRows = db
      .prepare('SELECT store_key, payload FROM fkmd_store')
      .all() as Array<{ store_key: string; payload: string }>;
    for (const local of localRows) {
      if (!remoteKeys.has(local.store_key)) {
        await pgPool.query(
          `INSERT INTO fkmd_store (store_key, payload, updated_at)
           VALUES ($1, $2::jsonb, NOW())
           ON CONFLICT(store_key) DO NOTHING`,
          [local.store_key, local.payload]
        );
      }
    }

    pgReady = true;
    dbInitialized = true;
    dirtyRemoteKeys.clear();
    notifyHydrationHooks();
    logger.info(
      'database',
      `Connected to PostgreSQL + local SQLite cache (${remoteRes.rows.length} record(s) hydrated). Session dir: ${sessionDir}`
    );
    return {
      engine: 'postgres+sqlite',
      dataDir,
      sessionDir,
      persistentVolumeMounted,
      hydratedKeys: remoteRes.rows.length,
    };
  } catch (err) {
    pgReady = false;
    dbInitialized = true;
    logger.warn(
      'database',
      `PostgreSQL unavailable (${(err as Error).message}). Using persistent SQLite database at ${dataDir}.`
    );
    return {
      engine: 'sqlite',
      dataDir,
      sessionDir,
      persistentVolumeMounted,
      hydratedKeys: 0,
    };
  }
}

export async function flushDatabaseWrites(timeoutMs = 2500): Promise<void> {
  const pending = Array.from(pendingWriteQueue.values());
  if (pending.length === 0) return;
  await Promise.race([
    Promise.allSettled(pending),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

export async function closeDatabase(): Promise<void> {
  if (mongoReconnectTimer) {
    clearTimeout(mongoReconnectTimer);
    mongoReconnectTimer = null;
  }
  await flushDatabaseWrites();
  if (mongoClient) {
    await mongoClient.close().catch(() => {});
    mongoClient = null;
    mongoDb = null;
    mongoCollection = null;
    mongoReady = false;
  }
  if (pgPool) {
    await pgPool.end().catch(() => {});
    pgPool = null;
    pgReady = false;
  }
}

export async function persistStoreKeyNow(
  key: string,
  value: unknown
): Promise<{
  persistedToMongo: boolean;
  persistedToPostgres: boolean;
  mongoConfigured: boolean;
  error?: string;
}> {
  const cleanKey = String(key);
  const serialized = JSON.stringify(value);
  const parsedPayload = JSON.parse(serialized) as unknown;
  const now = new Date().toISOString();

  try {
    const db = getSqliteDb();
    db.prepare(
      `INSERT INTO fkmd_store (store_key, payload, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(store_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
    ).run(cleanKey, serialized, now);
  } catch (err) {
    logger.warn('database', `SQLite immediate write failed for "${cleanKey}": ${(err as Error).message}`);
  }

  const prevMongoWrite = pendingWriteQueue.get(cleanKey);
  if (prevMongoWrite) {
    await prevMongoWrite.catch(() => {});
  }
  const prevPgWrite = pendingWriteQueue.get(`pg:${cleanKey}`);
  if (prevPgWrite) {
    await prevPgWrite.catch(() => {});
  }

  const mongoConfigured = Boolean(resolveMongoUri());
  let persistedToMongo = false;
  let persistedToPostgres = false;
  let error: string | undefined;

  if (mongoConfigured) {
    try {
      if (!mongoCollection || !mongoReady) {
        await ensureMongoConnection({ silentOnFailure: true });
      }
      if (mongoCollection && mongoReady) {
        await mongoCollection.updateOne(
          { store_key: cleanKey },
          {
            $set: {
              store_key: cleanKey,
              payload: parsedPayload,
              updated_at: new Date(),
            },
          },
          { upsert: true }
        );
        dirtyRemoteKeys.delete(cleanKey);
        persistedToMongo = true;
      } else if (mongoLastError) {
        error = mongoLastError;
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      logger.warn('database', `Direct MongoDB write failed for "${cleanKey}": ${error}`);
    }
  }

  if (pgPool && pgReady) {
    try {
      await pgPool.query(
        `INSERT INTO fkmd_store (store_key, payload, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT(store_key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
        [cleanKey, serialized]
      );
      persistedToPostgres = true;
    } catch (err) {
      const pgErr = err instanceof Error ? err.message : String(err);
      error = error || pgErr;
      logger.warn('database', `Direct PostgreSQL write failed for "${cleanKey}": ${pgErr}`);
    }
  }

  return {
    persistedToMongo,
    persistedToPostgres,
    mongoConfigured,
    ...(error ? { error } : {}),
  };
}

export async function refreshStoreKeysFromRemote(keys?: string[]): Promise<{
  synced: boolean;
  count: number;
  engine: 'mongodb+sqlite' | 'postgres+sqlite' | 'sqlite';
}> {
  const db = getSqliteDb();
  const cleanKeys = Array.isArray(keys) ? keys.map((k) => String(k).trim()).filter(Boolean) : [];
  const mongoUri = resolveMongoUri();

  if (mongoUri) {
    if (!mongoCollection || !mongoReady) {
      await ensureMongoConnection({ silentOnFailure: true });
    }
    if (mongoCollection && mongoReady) {
      const filter = cleanKeys.length > 0 ? { store_key: { $in: cleanKeys } } : {};
      const docs = await mongoCollection
        .find(filter, { projection: { _id: 0, store_key: 1, payload: 1 } })
        .toArray();
      const upsertLocal = db.prepare(
        `INSERT INTO fkmd_store (store_key, payload, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(store_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
      );
      const now = new Date().toISOString();
      for (const doc of docs) {
        if (!doc?.store_key) continue;
        upsertLocal.run(String(doc.store_key), JSON.stringify(doc.payload), now);
      }
      notifyHydrationHooks();
      return { synced: true, count: docs.length, engine: 'mongodb+sqlite' };
    }
  }

  if (pgPool && pgReady) {
    const rowsRes =
      cleanKeys.length > 0
        ? await pgPool.query<{ store_key: string; payload: unknown }>(
            'SELECT store_key, payload FROM fkmd_store WHERE store_key = ANY($1::text[])',
            [cleanKeys]
          )
        : await pgPool.query<{ store_key: string; payload: unknown }>(
            'SELECT store_key, payload FROM fkmd_store'
          );
    const upsertLocal = db.prepare(
      `INSERT INTO fkmd_store (store_key, payload, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(store_key) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`
    );
    const now = new Date().toISOString();
    for (const row of rowsRes.rows) {
      upsertLocal.run(String(row.store_key), JSON.stringify(row.payload), now);
    }
    notifyHydrationHooks();
    return { synced: true, count: rowsRes.rows.length, engine: 'postgres+sqlite' };
  }

  notifyHydrationHooks();
  return { synced: false, count: 0, engine: 'sqlite' };
}

export function getDatabaseStatus(): {
  engine: 'mongodb+sqlite' | 'postgres+sqlite' | 'sqlite';
  dataDir: string;
  sessionDir: string;
  persistentVolumeMounted: boolean;
  mongoConfigured: boolean;
  mongoReady: boolean;
  mongoDbName: string | null;
  mongoLastError: string | null;
  postgresConfigured: boolean;
} {
  const engine: 'mongodb+sqlite' | 'postgres+sqlite' | 'sqlite' =
    mongoCollection && mongoReady
      ? 'mongodb+sqlite'
      : pgPool && pgReady
        ? 'postgres+sqlite'
        : 'sqlite';
  const mongoConfigured = Boolean(resolveMongoUri());
  return {
    engine,
    dataDir: resolveDataDir(),
    sessionDir: resolveSessionDir(),
    persistentVolumeMounted: Boolean(resolvePersistentVolumeDir()),
    mongoConfigured,
    mongoReady: isMongoReady(),
    mongoDbName: mongoConfigured ? resolveMongoDbName() : null,
    mongoLastError,
    postgresConfigured: Boolean(process.env.DATABASE_URL?.trim()),
  };
}

const AUTH_BACKUP_PREFIX = 'auth_backup:';

export async function readLegacyAuthBackupsFromDb(): Promise<
  Array<{ sessionId: string; files: Record<string, string> }>
> {
  const out: Array<{ sessionId: string; files: Record<string, string> }> = [];
  const seen = new Set<string>();

  try {
    if (mongoCollection && mongoReady) {
      const docs = await mongoCollection
        .find(
          { store_key: { $regex: `^${AUTH_BACKUP_PREFIX}` } },
          { projection: { _id: 0, store_key: 1, payload: 1 } }
        )
        .toArray();
      for (const doc of docs) {
        const sessionId = String(doc.store_key || '')
          .slice(AUTH_BACKUP_PREFIX.length)
          .trim();
        const files = (doc.payload as { files?: Record<string, string> } | null)?.files;
        if (!sessionId || !files?.['creds.json'] || seen.has(sessionId)) continue;
        seen.add(sessionId);
        out.push({ sessionId, files });
      }
    }
  } catch (err) {
    logger.warn('database', `Legacy MongoDB auth backup read failed: ${(err as Error).message}`);
  }

  return out;
}

export function deleteAuthBackupFromDb(sessionKey: string): void {
  const key = `${AUTH_BACKUP_PREFIX}${sessionKey}`;
  try {
    const db = getSqliteDb();
    db.prepare('DELETE FROM fkmd_store WHERE store_key = ?').run(key);
  } catch {
    // Ignore local SQLite delete error
  }
  if (mongoCollection && mongoReady) {
    enqueueKeyWrite(key, async () => {
      if (!mongoCollection || !mongoReady) return;
      await mongoCollection.deleteOne({ store_key: String(key) }).catch(() => {});
    });
  }
  if (pgPool && pgReady) {
    enqueueKeyWrite(`pg:${key}`, async () => {
      if (!pgPool || !pgReady) return;
      await pgPool.query('DELETE FROM fkmd_store WHERE store_key = $1', [key]).catch(() => {});
    });
  }
}

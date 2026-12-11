import pino from 'pino';
import QRCode from 'qrcode';
import { Boom } from '@hapi/boom';
import {
  areJidsSameUser,
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  isLidUser as isBaileysLidUser,
  isPnUser,
  makeCacheableSignalKeyStore,
  makeWASocket,
  proto,
  WAMessageStubType,
  type BinaryNode,
  type CacheStore,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
} from '@whiskeysockets/baileys';
import { isValidPhone, loadConfig, normalizePhone, saveConfig } from '../config/bot.config.ts';
import { anticallStore } from '../utils/anticallStore.ts';
import {
  clearSessionChatData,
  getSessionChatMessages,
  getSessionMessageStats,
  listSessionChats,
  recordSessionChatMessage,
  removeSessionChatMessage,
  upsertSessionChatMeta,
  type LiveChatMediaType,
  type LiveChatMessage,
  type LiveChatThreadSummary,
} from '../utils/chatHistoryStore.ts';
import {
  inspectAndMitigateThreat,
  inspectMessagePayload,
  sanitizeMessageInPlace,
} from '../utils/crashGuard.ts';
import {
  checkAndRenewRuntimeDeploymentLease,
  claimRuntimeDeploymentLease,
  clearSessionAuth,
  getSavedSessionMeta,
  hasSavedSessionAuth,
  hasSavedSessionAuthAsync,
  hydrateMongoAuthRegistry,
  isRuntimeSuperseded,
  listSavedSessionIds,
  readAutoJoinMarkerFromDb,
  useMongoAuthState,
  writeAutoJoinMarkerToDb,
} from '../utils/mongoAuthState.ts';
import { dbGetSync, dbSetSync } from '../utils/db.ts';
import {
  extractBodyText,
  extractChannelTargets,
  extractFirstUrl,
  extractGroupInviteCode,
  extractGroupInviteCodes,
  findParticipant,
  getBotJids,
  getCachedGroupMetadata,
  getGroupMetadataFromCacheOnly,
  hasValidMediaPayload,
  invalidateGroupMetadataCache,
  isLidUser,
  isParticipantAdmin,
  jidUserPart,
  lookupKnownUserName,
  normalizeBareJid,
  rememberUserName,
  resolveSenderInfo,
  toTimestampMs,
  toTimestampSeconds,
  unwrapMessage,
} from '../utils/jidHelper.ts';
import { logger } from '../utils/logger.ts';
import {
  convertWebAudioToWhatsAppVoice,
  downloadMessageMedia,
  extractPeerDataResponseMessages,
  getUnavailableViewOnceRecord,
  hasUnavailableViewOnceKey,
  precacheViewOnceMedia,
  recordUnavailableViewOnceKey,
  registerSocketPlaceholderCache,
  sendEncryptedPayMessage,
  sendImmediateViewOncePdo,
} from '../utils/mediaHelper.ts';
import { pacedSendMessage } from '../utils/actionPacer.ts';
import { getRandomDelayMs } from '../utils/rateLimiter.ts';
import { startReminderScheduler } from '../utils/reminderStore.ts';
import {
  getOrDownloadStatusBuffer,
  getStatusById,
  hasGroupStatusMedia,
  listStatusesForDashboard,
  recordBroadcastStatus,
  type CachedStatusEntry,
  type DashboardStatusItem,
} from '../utils/statusStore.ts';
import { vipStore, type GroupConfig, type VipTier } from '../utils/vipStore.ts';
import { enforceGroupEditGuards, handleAntidelete, handleGroupParticipantsUpdate } from './group.ts';
import { handleIncomingMessage } from './message.ts';

export type ConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'qr_ready'
  | 'pairing_ready'
  | 'connected'
  | 'logged_out'
  | 'disconnected';

export interface ActiveSessionInfo {
  sessionId: string;
  phone: string;
  status: ConnectionStatus;
  connectedUser?: { id: string; name: string; phone: string };
  lastPairingCode?: string;
  createdAt: string;
}

interface MainBotState {
  status: ConnectionStatus;
  qrDataUrl: string | null;
  pairingCode: string | null;
  pairingPhone: string | null;
  connectedUser: { id: string; name: string; phone: string } | null;
  lastError: string | null;
  reconnectAttempts: number;
  startedAt: number;
  connectingSince: number;
}

type InternalWsClient = {
  isOpen?: boolean;
  isClosed?: boolean;
  isClosing?: boolean;
  isConnecting?: boolean;
  socket?: {
    readyState?: number;
    terminate?: () => void;
    ping?: () => void;
  } | null;
  on?: (ev: string, fn: (...args: unknown[]) => void) => void;
};

const baileysLogCooldown = new Map<string, number>();
const socketBufferTimeoutHits = new WeakMap<WASocket, { count: number; firstAt: number }>();
const socketDecryptFailureHits = new WeakMap<WASocket, { count: number; firstAt: number }>();

function createBaileysLogger(sessionKey: string, getSocket: () => WASocket | null) {
  const stream = {
    write(chunk: string) {
      try {
        const trimmed = chunk.trim();
        if (!trimmed) return;
        const parsed = JSON.parse(trimmed) as {
          level?: number;
          msg?: string;
          err?: { message?: string };
          error?: { message?: string };
          key?: { remoteJid?: string; id?: string };
        };
        const level = Number(parsed.level || 30);
        const rawMsg = String(parsed.msg || '').trim();
        const errDetail = String(parsed.err?.message || parsed.error?.message || '').trim();
        const fullMsg =
          errDetail && !rawMsg.includes(errDetail) ? (rawMsg ? `${rawMsg}: ${errDetail}` : errDetail) : rawMsg;
        if (!fullMsg) return;

        const sock = getSocket();
        const now = Date.now();

        if (/buffer timeout reached/i.test(fullMsg) && sock) {
          const prev = socketBufferTimeoutHits.get(sock);
          const withinWindow = Boolean(prev && now - prev.firstAt <= 120_000);
          const hits = withinWindow && prev ? prev.count + 1 : 1;
          socketBufferTimeoutHits.set(sock, {
            count: hits,
            firstAt: withinWindow && prev ? prev.firstAt : now,
          });
          logger.warn('baileys', `[${sessionKey}] ${fullMsg} (hit ${hits}/2)`);
          if (hits >= 2) {
            const t = setTimeout(() => {
              triggerSocketHealthRecovery(sock, sessionKey, 'Repeated Baileys event buffer timeout');
            }, 200);
            if (typeof t.unref === 'function') t.unref();
          }
          return;
        }

        if (/failed to decrypt message|bad mac|no session/i.test(fullMsg) && sock) {
          const prev = socketDecryptFailureHits.get(sock);
          const withinWindow = Boolean(prev && now - prev.firstAt <= 45_000);
          const hits = withinWindow && prev ? prev.count + 1 : 1;
          socketDecryptFailureHits.set(sock, {
            count: hits,
            firstAt: withinWindow && prev ? prev.firstAt : now,
          });
          if (hits === 1 || hits % 10 === 0) {
            const jidTag = parsed.key?.remoteJid ? ` (${parsed.key.remoteJid})` : '';
            logger.warn('baileys', `[${sessionKey}] ${fullMsg}${jidTag} [${hits}x]`);
          }
          return;
        }

        const cooldownKey = `${sessionKey}:${level}:${fullMsg.slice(0, 80)}`;
        const lastLogged = baileysLogCooldown.get(cooldownKey) || 0;
        if (now - lastLogged < 15_000) return;
        baileysLogCooldown.set(cooldownKey, now);
        if (baileysLogCooldown.size > 300) {
          const oldest = baileysLogCooldown.keys().next().value;
          if (oldest) baileysLogCooldown.delete(oldest);
        }

        if (level >= 50) {
          logger.error('baileys', `[${sessionKey}] ${fullMsg}`);
        } else {
          logger.warn('baileys', `[${sessionKey}] ${fullMsg}`);
        }
      } catch {
        // Ignore unparseable pino output
      }
    },
  };
  return pino({ level: 'warn' }, stream);
}

let mainSock: WASocket | null = null;
let reconnectTimer: NodeJS.Timeout | null = null;
let mainBotGeneration = 0;
const vipSubSockets = new Map<string, { sock: WASocket; info: ActiveSessionInfo }>();
const vipReconnectTimers = new Map<string, NodeJS.Timeout>();
const subSessionGenerations = new Map<string, number>();
const subConnectingSince = new Map<string, number>();
const lastSocketRxAt = new WeakMap<WASocket, number>();
const lastSocketProbeAt = new WeakMap<WASocket, number>();
const socketConnectedAt = new WeakMap<WASocket, number>();
const lastPresenceRefreshAt = new WeakMap<WASocket, number>();
const nextPresenceRefreshMs = new WeakMap<WASocket, number>();
const activeProbes = new WeakMap<WASocket, Promise<boolean>>();
const bootOverlap440Count = new Map<string, number>();
const messageCache = new Map<string, WAMessage>();
const messageByIdCache = new Map<string, WAMessage>();
const pendingFreshPairs = new Set<string>();

export function isSocketWsDead(
  sock: WASocket | null | undefined,
  options?: { allowConnecting?: boolean }
): boolean {
  if (!sock) return true;
  const ws = (sock as unknown as { ws?: InternalWsClient }).ws;
  if (!ws) return false;
  if (ws.isClosed || ws.isClosing) return true;
  const rawReadyState = ws.socket?.readyState;
  if (typeof rawReadyState === 'number' && rawReadyState > 1) return true;
  if (ws.isOpen === false && !(options?.allowConnecting && ws.isConnecting)) return true;
  return false;
}

function trackSocketActivity(sock: WASocket): void {
  const now = Date.now();
  lastSocketRxAt.set(sock, now);
  const ws = (sock as unknown as { ws?: InternalWsClient }).ws;
  if (!ws || typeof ws.on !== 'function') return;
  const bump = () => {
    lastSocketRxAt.set(sock, Date.now());
  };
  ws.on('frame', bump);
  ws.on('message', bump);
  ws.on('pong', bump);
}

export function forceCloseSocket(
  sock: WASocket | null | undefined,
  reason?: Error
): void {
  if (!sock) return;
  const ws = (sock as unknown as { ws?: InternalWsClient }).ws;
  const rawSocket = ws?.socket;
  const alreadyDeadOrClosing = Boolean(
    ws?.isClosed || ws?.isClosing || (typeof rawSocket?.readyState === 'number' && rawSocket.readyState >= 2)
  );
  try {
    sock.end(reason);
  } catch {
    // Ignore socket end error
  }
  if (rawSocket && typeof rawSocket.terminate === 'function') {
    if (alreadyDeadOrClosing) {
      try {
        rawSocket.terminate();
      } catch {
        // Ignore raw terminate error
      }
    } else {
      const killTimer = setTimeout(() => {
        try {
          if (rawSocket.readyState !== 3) {
            rawSocket.terminate?.();
          }
        } catch {
          // Ignore raw terminate error
        }
      }, 1200);
      killTimer.unref?.();
    }
  }
}

export async function probeSocketAlive(
  sock: WASocket | null | undefined,
  timeoutMs = 8000
): Promise<boolean> {
  if (!sock || isSocketWsDead(sock)) return false;
  const existing = activeProbes.get(sock);
  if (existing) return existing;

  const probePromise = (async () => {
    const rawQuery = (sock as unknown as { query?: (node: BinaryNode, t?: number) => Promise<unknown> }).query;
    if (typeof rawQuery !== 'function') {
      return !isSocketWsDead(sock);
    }
    const queryFn = rawQuery.bind(sock);
    const genTag = (sock as unknown as { generateMessageTag?: () => string }).generateMessageTag;
    const ws = (sock as unknown as { ws?: InternalWsClient }).ws;
    try {
      ws?.socket?.ping?.();
    } catch {
      // Non-fatal if raw ping unsupported
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        queryFn({
          tag: 'iq',
          attrs: {
            id: typeof genTag === 'function' ? genTag() : `probe-${Date.now()}`,
            to: 's.whatsapp.net',
            type: 'get',
            xmlns: 'w:p',
          },
          content: [{ tag: 'ping', attrs: {} }],
        }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Keepalive ping probe timed out')), timeoutMs);
        }),
      ]);
      const now = Date.now();
      lastSocketRxAt.set(sock, now);
      lastSocketProbeAt.set(sock, now);
      return true;
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  })().finally(() => {
    activeProbes.delete(sock);
  });

  activeProbes.set(sock, probePromise);
  return probePromise;
}

function triggerSocketHealthRecovery(sock: WASocket, sessionKey: string, reason: string): void {
  if (sessionKey === 'main') {
    if (mainSock !== sock) return;
    logger.warn('watchdog', `Main socket transport stalled (${reason}). Recycling connection...`);
    mainBotGeneration += 1;
    mainSock = null;
    botState.status = 'disconnected';
    botState.connectedUser = null;
    forceCloseSocket(sock, new Boom(reason, { statusCode: DisconnectReason.connectionLost }));
    if (hasSavedSessionAuth('main') && !reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void startMainBot();
      }, 1500);
    }
    return;
  }

  const active = vipSubSockets.get(sessionKey);
  if (!active || active.sock !== sock) return;
  logger.warn('watchdog', `Session ${sessionKey} transport stalled (${reason}). Recycling connection...`);
  const nextGen = (subSessionGenerations.get(sessionKey) || 0) + 1;
  subSessionGenerations.set(sessionKey, nextGen);
  active.info.status = 'disconnected';
  vipSubSockets.delete(sessionKey);
  forceCloseSocket(sock, new Boom(reason, { statusCode: DisconnectReason.connectionLost }));
  if (hasSavedSessionAuth(sessionKey) && !vipReconnectTimers.has(sessionKey)) {
    const cleanPhone = active.info.phone || sessionKey.replace(/^vip_/, '');
    const timer = setTimeout(() => {
      vipReconnectTimers.delete(sessionKey);
      void connectSubSession({
        sessionId: sessionKey,
        cleanPhone,
        reconnectAttempt: 1,
        existingInfo: active.info,
        requestPairingCode: false,
      });
    }, 1500);
    vipReconnectTimers.set(sessionKey, timer);
  }
}

function createBoundedCacheStore(maxEntries = 3000, ttlMs = 10 * 60_000): CacheStore {
  const store = new Map<string, { value: unknown; expiresAt: number }>();
  return {
    get<T>(key: string): T | undefined {
      const entry = store.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt <= Date.now()) {
        store.delete(key);
        return undefined;
      }
      return entry.value as T;
    },
    set<T>(key: string, value: T): void {
      const now = Date.now();
      store.set(key, { value, expiresAt: now + ttlMs });
      if (store.size > maxEntries) {
        const oldest = store.keys().next().value;
        if (oldest) store.delete(oldest);
      }
    },
    del(key: string): void {
      store.delete(key);
    },
    flushAll(): void {
      store.clear();
    },
  };
}

// Shared bounded cache across sockets avoids spawning hundreds of NodeCache timers
const sharedMsgRetryCache = createBoundedCacheStore(4000, 5 * 60_000);
const sharedPlaceholderResendCache = createBoundedCacheStore(2000, 45_000);

function cacheMessage(msg: WAMessage): void {
  const jid = msg.key?.remoteJid;
  const id = msg.key?.id;
  if (!jid || !id || !msg.message) return;
  const bareJid = normalizeBareJid(jid);
  const cacheKey = `${bareJid}:${id}`;

  // Never overwrite an intact cached media message (e.g. unopened View-Once) with a stripped/opened update
  const existing = messageCache.get(cacheKey) || messageByIdCache.get(id);
  if (existing?.message) {
    const existingHasMedia = hasValidMediaPayload(unwrapMessage(existing.message) || existing.message);
    const nextHasMedia = hasValidMediaPayload(unwrapMessage(msg.message) || msg.message);
    if (existingHasMedia && !nextHasMedia) {
      return;
    }
  }

  messageCache.set(cacheKey, msg);
  messageByIdCache.set(id, msg);
  if (messageCache.size > 4000) {
    const oldest = messageCache.keys().next().value;
    if (oldest) messageCache.delete(oldest);
  }
  if (messageByIdCache.size > 4000) {
    const oldestId = messageByIdCache.keys().next().value;
    if (oldestId) messageByIdCache.delete(oldestId);
  }
}

function getCachedMessage(chatId: string, msgId: string): WAMessage | undefined {
  const bareChat = normalizeBareJid(chatId);
  return (
    messageCache.get(`${bareChat}:${msgId}`) ||
    messageCache.get(`${chatId}:${msgId}`) ||
    messageByIdCache.get(msgId)
  );
}

async function getBaileysMessage(key: WAMessageKey) {
  if (!key.id) return undefined;
  return getCachedMessage(key.remoteJid || '', key.id)?.message || undefined;
}

// Cache WA Web version in memory so pairing doesn't block on network fetch every request
let cachedWaVersion: [number, number, number] | undefined;
let waVersionFetchedAt = 0;

function invalidateWaVersionCache(): void {
  cachedWaVersion = undefined;
  waVersionFetchedAt = 0;
}

async function getFastWaVersion(): Promise<[number, number, number] | undefined> {
  const now = Date.now();
  if (cachedWaVersion && now - waVersionFetchedAt < 6 * 60 * 60 * 1000) {
    return cachedWaVersion;
  }
  try {
    const webRes = await Promise.race([
      fetchLatestWaWebVersion({}),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
    ]);
    if (webRes && !('error' in webRes && webRes.error) && Array.isArray(webRes.version)) {
      cachedWaVersion = webRes.version;
      waVersionFetchedAt = now;
      return cachedWaVersion;
    }
  } catch {
    // Fall through to bundled Baileys version fallback
  }
  try {
    const res = await Promise.race([
      fetchLatestBaileysVersion(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
    ]);
    if (res && Array.isArray(res.version)) {
      cachedWaVersion = res.version;
      waVersionFetchedAt = now;
      return cachedWaVersion;
    }
  } catch {
    // Fallback to Baileys bundled WA version
  }
  return cachedWaVersion;
}

const botState: MainBotState = {
  status: 'idle',
  qrDataUrl: null,
  pairingCode: null,
  pairingPhone: null,
  connectedUser: null,
  lastError: null,
  reconnectAttempts: 0,
  startedAt: Date.now(),
  connectingSince: 0,
};

function formatPairingCode(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  if (clean.length === 8) {
    return `${clean.slice(0, 4)}-${clean.slice(4, 8)}`;
  }
  return clean;
}

function isTerminalDisconnect(statusCode: number | undefined): boolean {
  return (
    statusCode === DisconnectReason.loggedOut ||
    statusCode === DisconnectReason.badSession ||
    statusCode === DisconnectReason.multideviceMismatch ||
    statusCode === 401 ||
    statusCode === 403
  );
}

async function resolveConnectionReplacedDisposition(sessionKey: string): Promise<'superseded' | 'retry_overlap' | 'external_conflict'> {
  const leaseAlive = await checkAndRenewRuntimeDeploymentLease().catch(() => !isRuntimeSuperseded());
  if (!leaseAlive || isRuntimeSuperseded()) {
    return 'superseded';
  }
  const withinBootWindow = Date.now() - botState.startedAt < 90_000;
  const count = (bootOverlap440Count.get(sessionKey) || 0) + 1;
  if (withinBootWindow && count <= 4) {
    bootOverlap440Count.set(sessionKey, count);
    return 'retry_overlap';
  }
  return 'external_conflict';
}

function findBinaryChild(node: BinaryNode | undefined, tag: string): BinaryNode | undefined {
  if (!node || !Array.isArray(node.content)) return undefined;
  return node.content.find(
    (child): child is BinaryNode => typeof child === 'object' && child !== null && child.tag === tag
  );
}

async function requestVerifiedPairingCode(params: {
  sock: WASocket;
  cleanPhone: string;
  saveCreds: () => Promise<void>;
}): Promise<string> {
  const { sock, cleanPhone, saveCreds } = params;
  if (isSocketWsDead(sock)) {
    throw new Error('WhatsApp socket closed before pairing code registration.');
  }

  const ws = (sock as unknown as {
    ws?: {
      isOpen?: boolean;
      on?: (ev: string, fn: (...args: unknown[]) => void) => void;
      off?: (ev: string, fn: (...args: unknown[]) => void) => void;
    };
  }).ws;

  let settled = false;
  let generatedFormattedCode = '';
  let resolveConfirm!: () => void;
  let rejectConfirm!: (err: Error) => void;

  const confirmPromise = new Promise<void>((resolve, reject) => {
    resolveConfirm = resolve;
    rejectConfirm = reject;
  });

  const onIqNode = (rawNode: unknown) => {
    if (settled) return;
    const node = rawNode as BinaryNode | undefined;
    if (!node || node.tag !== 'iq') return;
    const iqType = node.attrs?.type;
    const linkReg = findBinaryChild(node, 'link_code_companion_reg');
    if (iqType === 'result' && linkReg) {
      settled = true;
      resolveConfirm();
      return;
    }
    if (iqType === 'error') {
      const errNode = findBinaryChild(node, 'error');
      const errCode = Number(errNode?.attrs?.code || 0);
      const errText = errNode?.attrs?.text || '';
      settled = true;
      if (errCode === 429) {
        rejectConfirm(
          new Error('WhatsApp temporarily rate-limited pairing for this number. Wait a few minutes and try again.')
        );
      } else if (errCode === 400 || errCode === 404 || errCode === 406) {
        rejectConfirm(
          new Error(
            `WhatsApp rejected pairing for +${cleanPhone} (error ${errCode}${errText ? `: ${errText}` : ''}). Verify the phone number and country code.`
          )
        );
      } else {
        rejectConfirm(
          new Error(
            `WhatsApp pairing error${errCode ? ` (${errCode})` : ''}${errText ? `: ${errText}` : '.'}`
          )
        );
      }
    }
  };

  const onConnectionUpdate = (upd: { connection?: string; lastDisconnect?: { error?: unknown } }) => {
    if (settled) return;
    if (upd.connection === 'close') {
      const statusCode = (upd.lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      if (statusCode === 405) {
        invalidateWaVersionCache();
      }
      const msg =
        statusCode === 405
          ? 'WhatsApp rejected client handshake (405). Refreshed client version — please try again.'
          : (upd.lastDisconnect?.error as Error | undefined)?.message ||
            'WhatsApp connection closed before confirming pairing code.';
      settled = true;
      rejectConfirm(new Error(msg));
    }
  };

  ws?.on?.('CB:iq', onIqNode);
  sock.ev.on('connection.update', onConnectionUpdate);

  const settleTimer = setTimeout(() => {
    if (settled) return;
    settled = true;
    if (isSocketWsDead(sock) || ws?.isOpen === false) {
      rejectConfirm(new Error('WhatsApp connection dropped before pairing code confirmation.'));
    } else {
      resolveConfirm();
    }
  }, 3800);

  try {
    const rawCode = await sock.requestPairingCode(cleanPhone);
    generatedFormattedCode = formatPairingCode(rawCode);
    await saveCreds().catch(() => {});
    await confirmPromise;
    return generatedFormattedCode;
  } finally {
    settled = true;
    clearTimeout(settleTimer);
    ws?.off?.('CB:iq', onIqNode);
    sock.ev.off('connection.update', onConnectionUpdate);
  }
}

const CONNECT_NOTICE_STORE_KEY = 'connect_notice_state';
const CONNECT_NOTICE_COOLDOWN_MS = 12 * 60 * 60_000;
const lastConnectNoticeAt = new Map<string, number>();
const lastCallNoticeAt = new Map<string, number>();

function getLastConnectNoticeAt(sessionKey: string): number {
  const mem = lastConnectNoticeAt.get(sessionKey);
  if (typeof mem === 'number' && mem > 0) return mem;
  const persisted = dbGetSync<Record<string, number>>(CONNECT_NOTICE_STORE_KEY);
  const stored = persisted && typeof persisted[sessionKey] === 'number' ? persisted[sessionKey] : 0;
  if (stored > 0) {
    lastConnectNoticeAt.set(sessionKey, stored);
  }
  return stored;
}

function setLastConnectNoticeAt(sessionKey: string, timestamp: number): void {
  lastConnectNoticeAt.set(sessionKey, timestamp);
  const persisted = { ...(dbGetSync<Record<string, number>>(CONNECT_NOTICE_STORE_KEY) || {}) };
  persisted[sessionKey] = timestamp;
  dbSetSync(CONNECT_NOTICE_STORE_KEY, persisted);
}

export async function runAutoJoinForSocket(params: {
  sock: WASocket;
  sessionKey: string;
  forceCheck?: boolean;
}): Promise<{ groupsJoined: number; channelsFollowed: number }> {
  const { sock, sessionKey, forceCheck = false } = params;
  const cfg = loadConfig();
  const groupCodes = extractGroupInviteCodes(cfg.autoJoinGroupInvite);
  const channelTargets = extractChannelTargets(cfg.autoJoinChannelInvite);
  if (groupCodes.length === 0 && channelTargets.length === 0) {
    return { groupsJoined: 0, channelsFollowed: 0 };
  }

  const state = await readAutoJoinMarkerFromDb(sessionKey);

  let groupsJoined = 0;
  let channelsFollowed = 0;
  let dirty = false;

  let actionCount = 0;
  for (const code of groupCodes) {
    if (!forceCheck && state.groupCodes.includes(code)) continue;
    if (actionCount > 0) {
      await new Promise((r) => setTimeout(r, getRandomDelayMs(3000, 5000)));
    }
    actionCount += 1;
    try {
      await sock.groupAcceptInvite(code);
      if (!state.groupCodes.includes(code)) state.groupCodes.push(code);
      groupsJoined += 1;
      dirty = true;
      logger.info('connection', `Session ${sessionKey} auto-joined group invite (${code}).`);
    } catch (err) {
      const msg = (err as Error).message || '';
      if (/already|409|conflict/i.test(msg)) {
        if (!state.groupCodes.includes(code)) {
          state.groupCodes.push(code);
          dirty = true;
        }
        logger.info('connection', `Session ${sessionKey} already in configured group (${code}).`);
      } else {
        logger.warn('connection', `Auto-join group skipped for ${sessionKey} (${code}): ${msg}`);
      }
    }
  }

  for (const target of channelTargets) {
    const markerKey = `${target.type}:${target.value}`;
    if (!forceCheck && state.channelKeys.includes(markerKey)) continue;
    if (actionCount > 0) {
      await new Promise((r) => setTimeout(r, getRandomDelayMs(3000, 5000)));
    }
    actionCount += 1;
    try {
      let newsletterJid = target.type === 'jid' ? target.value : '';
      let newsletterName = '';
      if (target.type === 'invite' && typeof sock.newsletterMetadata === 'function') {
        const meta = (await sock.newsletterMetadata('invite', target.value)) as {
          id?: string;
          jid?: string;
          name?: string;
          thread_metadata?: { name?: { text?: string } };
        } | null;
        newsletterJid = String(meta?.id || meta?.jid || '').trim();
        newsletterName = String(meta?.thread_metadata?.name?.text || meta?.name || '').trim();
      }
      const latestCfg = loadConfig();
      const menuSource = String(latestCfg.menuChannelUrl || latestCfg.autoJoinChannelInvite || '').trim();
      if (
        newsletterJid &&
        menuSource &&
        menuSource.includes(target.value) &&
        (latestCfg.menuChannelJid !== newsletterJid ||
          latestCfg.menuChannelResolvedFor !== target.value)
      ) {
        saveConfig({
          menuChannelJid: newsletterJid,
          menuChannelResolvedFor: target.value,
          ...(newsletterName &&
          (!latestCfg.menuChannelName || latestCfg.menuChannelName === 'FADI KING MD OFFICIAL')
            ? { menuChannelName: newsletterName }
            : {}),
        });
      }
      if (newsletterJid && typeof sock.newsletterFollow === 'function') {
        await sock.newsletterFollow(newsletterJid);
        if (!state.channelKeys.includes(markerKey)) {
          state.channelKeys.push(markerKey);
          dirty = true;
        }
        channelsFollowed += 1;
        logger.info('connection', `Session ${sessionKey} auto-followed channel (${target.value}).`);
      } else {
        logger.warn('connection', `Channel follow skipped for ${sessionKey}: newsletter JID unavailable.`);
      }
    } catch (err) {
      const msg = (err as Error).message || '';
      if (/already|409|conflict/i.test(msg)) {
        if (!state.channelKeys.includes(markerKey)) {
          state.channelKeys.push(markerKey);
          dirty = true;
        }
      } else {
        logger.warn('connection', `Auto-follow channel skipped for ${sessionKey} (${target.value}): ${msg}`);
      }
    }
  }

  if (dirty) {
    await writeAutoJoinMarkerToDb(sessionKey, state).catch(() => {});
  }

  return { groupsJoined, channelsFollowed };
}

export async function syncAutoJoinsAcrossConnectedSessions(): Promise<void> {
  const tasks: Array<() => Promise<unknown>> = [];
  if (mainSock && botState.status === 'connected') {
    const s = mainSock;
    tasks.push(() =>
      runAutoJoinForSocket({
        sock: s,
        sessionKey: 'main',
      })
    );
  }
  for (const [sessionId, entry] of vipSubSockets.entries()) {
    if (entry.info.status === 'connected') {
      const s = entry.sock;
      tasks.push(() =>
        runAutoJoinForSocket({
          sock: s,
          sessionKey: sessionId,
        })
      );
    }
  }
  for (let i = 0; i < tasks.length; i += 1) {
    await tasks[i]().catch(() => {});
    if (i < tasks.length - 1) {
      await new Promise((r) => setTimeout(r, getRandomDelayMs(3000, 5000)));
    }
  }
}

export async function applyAlwaysOnlinePresenceAcrossSockets(enabled: boolean): Promise<void> {
  const presence = enabled ? 'available' : 'unavailable';
  if (mainSock && botState.status === 'connected') {
    await mainSock.sendPresenceUpdate(presence).catch(() => {});
  }
  for (const entry of vipSubSockets.values()) {
    if (entry.info.status === 'connected') {
      await entry.sock.sendPresenceUpdate(presence).catch(() => {});
    }
  }
}

function handleSessionOpenActions(params: {
  sock: WASocket;
  sessionKey: string;
  phone: string;
  isFreshPair: boolean;
}): void {
  const { sock, sessionKey, phone, isFreshPair } = params;
  const cfg = loadConfig();
  const targetJid = phone ? `${phone}@s.whatsapp.net` : sock.user?.id || '';
  const wasPendingFreshPair = pendingFreshPairs.delete(sessionKey);
  const effectiveFreshPair = isFreshPair || wasPendingFreshPair;

  if (phone) {
    vipStore.recordConnectedSession({
      number: phone,
      name: sock.user?.name || (sessionKey === 'main' ? cfg.botName : `+${phone}`),
      sessionId: sessionKey,
      incrementCount: effectiveFreshPair,
      status: 'connected',
    });
  }

  if (cfg.alwaysOnline) {
    void sock.sendPresenceUpdate('available').catch(() => {});
  }

  // 1. Send connection confirmation message into bot's own IB/DM only on fresh pairing or >=12h gap (persisted across restarts)
  if (cfg.sendConnectSelfMessage && targetJid) {
    const now = Date.now();
    const prevAt = getLastConnectNoticeAt(sessionKey);
    if (effectiveFreshPair || (prevAt > 0 && now - prevAt > CONNECT_NOTICE_COOLDOWN_MS)) {
      setLastConnectNoticeAt(sessionKey, now);
      const t = setTimeout(() => {
        void pacedSendMessage(sock, targetJid, {
          text: [
            `*${cfg.botName} Connected!*`,
            `Your WhatsApp Multi-Device bot (+${phone}) is online and ready.`,
            `Type *${cfg.prefix}menu* to view all commands.`,
          ].join('\n'),
        }).catch(() => {});
      }, getRandomDelayMs(3000, 5000));
      if (typeof t.unref === 'function') t.unref();
    } else if (prevAt === 0) {
      setLastConnectNoticeAt(sessionKey, now);
    }
  }

  // 2. Automatically join configured WhatsApp Group(s) & Channel(s) upon pairing
  const joinTimer = setTimeout(() => {
    void runAutoJoinForSocket({
      sock,
      sessionKey,
      forceCheck: effectiveFreshPair,
    });
    const currentCfg = loadConfig();
    const channelSource = String(currentCfg.menuChannelUrl || currentCfg.autoJoinChannelInvite || '').trim();
    if (channelSource) {
      const codeMatch = channelSource.match(/whatsapp\.com\/channel\/(?:invite\/)?([A-Za-z0-9_-]+)/i);
      const code = codeMatch ? codeMatch[1] : '';
      if (!currentCfg.menuChannelJid || (code && currentCfg.menuChannelResolvedFor !== code)) {
        void resolveNewsletterMetadataFromActiveSockets(channelSource)
          .then((resolved) => {
            if (!resolved?.jid) return;
            const latest = loadConfig();
            const useName =
              resolved.name &&
              (!latest.menuChannelName || latest.menuChannelName === 'FADI KING MD OFFICIAL');
            saveConfig({
              menuChannelJid: resolved.jid,
              menuChannelResolvedFor: code || resolved.jid,
              ...(useName ? { menuChannelName: resolved.name } : {}),
            });
          })
          .catch(() => {});
      }
    }
  }, getRandomDelayMs(2800, 4600));
  if (typeof joinTimer.unref === 'function') joinTimer.unref();
}

async function handleIncomingCalls(
  sock: WASocket,
  calls: Array<{ id: string; from: string; status: string; isVideo?: boolean; isGroup?: boolean }>
): Promise<void> {
  const cfg = loadConfig();
  for (const call of calls) {
    if (call.status !== 'offer' || !call.from || !call.id) continue;
    const bareFrom = normalizeBareJid(call.from);
    const candidates = [bareFrom];
    if (isLidUser(bareFrom) && sock.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const pn = await sock.signalRepository.lidMapping.getPNForLID(bareFrom);
        if (pn) candidates.push(normalizeBareJid(pn));
      } catch {
        // Ignore missing LID mapping
      }
    }

    const decision = anticallStore.shouldRejectCall(candidates, cfg.anticallGlobal);
    if (!decision.reject) continue;

    try {
      await sock.rejectCall(call.id, call.from);
      const callerLabel = jidUserPart(candidates.find((c) => c.endsWith('@s.whatsapp.net')) || bareFrom);
      logger.security(
        'anticall',
        `Rejected incoming ${call.isVideo ? 'video' : 'voice'} call from +${callerLabel} (${decision.reason})`
      );

      const now = Date.now();
      const prevNotice = lastCallNoticeAt.get(bareFrom) || 0;
      if (now - prevNotice > 60_000 && !call.isGroup) {
        lastCallNoticeAt.set(bareFrom, now);
        await pacedSendMessage(
          sock,
          call.from,
          {
            text: `*Anti-Call Active*\nCalls are currently disabled on this ${cfg.botName} account. Please send a text message instead.`,
          },
          undefined,
          { waitIfIdle: true }
        ).catch(() => {});
      }
    } catch (err) {
      logger.warn('anticall', `Failed rejecting call from ${call.from}: ${(err as Error).message}`);
    }
  }
}

interface LiveMediaSummary {
  mediaType: LiveChatMediaType;
  displayText: string;
  mimetype?: string;
  fileName?: string;
  hasMedia?: boolean;
  ptt?: boolean;
  seconds?: number;
  locationLat?: number;
  locationLng?: number;
  locationName?: string;
}

const liveMediaBufferCache = new Map<
  string,
  { buffer: Buffer; mimetype: string; fileName: string; cachedAt: number }
>();

function cacheLiveMediaBuffer(
  cacheKey: string,
  buffer: Buffer,
  mimetype: string,
  fileName: string
): void {
  if (!cacheKey || !buffer || buffer.length === 0 || buffer.length > 16 * 1024 * 1024) return;
  liveMediaBufferCache.delete(cacheKey);
  liveMediaBufferCache.set(cacheKey, {
    buffer,
    mimetype,
    fileName,
    cachedAt: Date.now(),
  });
  let totalBytes = 0;
  for (const item of liveMediaBufferCache.values()) {
    totalBytes += item.buffer.length;
  }
  while (liveMediaBufferCache.size > 40 || totalBytes > 42 * 1024 * 1024) {
    const oldestKey = liveMediaBufferCache.keys().next().value;
    if (!oldestKey) break;
    const evicted = liveMediaBufferCache.get(oldestKey);
    totalBytes -= evicted?.buffer.length || 0;
    liveMediaBufferCache.delete(oldestKey);
  }
}

function sanitizeDownloadFilename(name: string, fallbackExt = 'bin'): string {
  const cleaned = String(name || '')
    .replace(/[/\\?%*:|"<>]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned) return cleaned.slice(0, 120);
  return `whatsapp-media.${fallbackExt}`;
}

function extensionFromMime(mime: string): string {
  const m = String(mime || '').toLowerCase().split(';')[0].trim();
  if (m === 'image/jpeg' || m === 'image/jpg') return 'jpg';
  if (m === 'image/png') return 'png';
  if (m === 'image/webp') return 'webp';
  if (m === 'image/gif') return 'gif';
  if (m === 'video/mp4') return 'mp4';
  if (m === 'video/webm') return 'webm';
  if (m === 'audio/ogg' || m === 'application/ogg') return 'ogg';
  if (m === 'audio/mpeg') return 'mp3';
  if (m === 'audio/mp4' || m === 'audio/aac') return 'm4a';
  if (m === 'audio/wav') return 'wav';
  if (m === 'application/pdf') return 'pdf';
  if (m.includes('zip')) return 'zip';
  return 'bin';
}

function detectLiveMediaSummary(message: WAMessage['message']): LiveMediaSummary {
  const inner = unwrapMessage(message);
  if (!inner) return { mediaType: 'other', displayText: '' };

  const text = extractBodyText(message).trim();
  if (inner.imageMessage) {
    return {
      mediaType: 'image',
      displayText: text || '[Photo]',
      mimetype: inner.imageMessage.mimetype || 'image/jpeg',
      hasMedia: true,
    };
  }
  if (inner.videoMessage || inner.ptvMessage) {
    const v = inner.videoMessage || inner.ptvMessage;
    return {
      mediaType: 'video',
      displayText: text || '[Video]',
      mimetype: v?.mimetype || 'video/mp4',
      seconds: v?.seconds ?? undefined,
      hasMedia: true,
    };
  }
  if (inner.audioMessage) {
    const isPtt = Boolean(inner.audioMessage.ptt);
    return {
      mediaType: 'audio',
      displayText: text || (isPtt ? '[Voice Note]' : '[Audio]'),
      mimetype: inner.audioMessage.mimetype || 'audio/ogg; codecs=opus',
      ptt: isPtt,
      seconds: inner.audioMessage.seconds ?? undefined,
      hasMedia: true,
    };
  }
  if (inner.stickerMessage) {
    return {
      mediaType: 'sticker',
      displayText: '[Sticker]',
      mimetype: inner.stickerMessage.mimetype || 'image/webp',
      hasMedia: true,
    };
  }
  if (inner.documentMessage) {
    const fileName = inner.documentMessage.fileName || 'Document';
    return {
      mediaType: 'document',
      displayText: text || fileName,
      mimetype: inner.documentMessage.mimetype || 'application/octet-stream',
      fileName,
      hasMedia: true,
    };
  }
  if (inner.locationMessage || inner.liveLocationMessage) {
    const loc = inner.locationMessage || inner.liveLocationMessage;
    const lat = typeof loc?.degreesLatitude === 'number' ? loc.degreesLatitude : undefined;
    const lng = typeof loc?.degreesLongitude === 'number' ? loc.degreesLongitude : undefined;
    const locName = inner.locationMessage?.name || inner.locationMessage?.address || undefined;
    return {
      mediaType: 'location',
      displayText: text || locName || '[Shared Location]',
      locationLat: lat,
      locationLng: lng,
      locationName: locName,
    };
  }
  if (inner.contactMessage || inner.contactsArrayMessage) {
    const cName = inner.contactMessage?.displayName || 'Contact';
    return { mediaType: 'contact', displayText: `[Contact: ${cName}]` };
  }
  if (inner.pollCreationMessage || inner.pollCreationMessageV2 || inner.pollCreationMessageV3) {
    const q =
      inner.pollCreationMessage?.name ||
      inner.pollCreationMessageV2?.name ||
      inner.pollCreationMessageV3?.name ||
      'Poll';
    return { mediaType: 'poll', displayText: `[Poll] ${q}` };
  }
  if (inner.requestPaymentMessage || inner.sendPaymentMessage) {
    return { mediaType: 'payment', displayText: text ? `[Payment] ${text}` : '[Payment Request]' };
  }
  if (text) {
    return { mediaType: 'text', displayText: text };
  }
  return { mediaType: 'other', displayText: '' };
}

async function recordSocketMessageToLiveStore(
  sock: WASocket,
  sessionKey: string,
  msg: WAMessage
): Promise<void> {
  try {
    const rawChatId = msg.key?.remoteJid;
    if (!rawChatId || rawChatId === 'status@broadcast' || !msg.message) return;
    if (msg.message.protocolMessage && !msg.message.editedMessage) return;

    const chatId = normalizeBareJid(rawChatId);
    if (!chatId || chatId === 'status@broadcast') return;

    const mediaSummary = detectLiveMediaSummary(msg.message);
    if (!mediaSummary.displayText) return;

    const isGroup = chatId.endsWith('@g.us');
    const fromMe = Boolean(msg.key?.fromMe);
    const { senderJid, senderNumber } = await resolveSenderInfo(sock, msg);

    if (!fromMe && msg.pushName) {
      rememberUserName(senderJid, msg.pushName);
      rememberUserName(senderNumber, msg.pushName);
      if (!isGroup) {
        rememberUserName(chatId, msg.pushName);
      }
    }

    const senderName = fromMe
      ? sock.user?.name || 'You'
      : msg.pushName || lookupKnownUserName(senderJid) || (senderNumber ? `+${senderNumber}` : 'User');

    let chatName: string | undefined;
    if (isGroup) {
      const cachedGroup = await getGroupMetadataFromCacheOnly(chatId);
      chatName = cachedGroup?.subject;
    } else if (!fromMe && msg.pushName) {
      chatName = msg.pushName;
    } else {
      chatName = lookupKnownUserName(chatId) || undefined;
    }

    const rawTsMs = toTimestampMs(msg.messageTimestamp);
    const timestamp = rawTsMs > 0 ? rawTsMs : Date.now();

    recordSessionChatMessage(sessionKey, {
      id: msg.key?.id || `${timestamp}-${Math.random().toString(36).slice(2, 7)}`,
      chatId,
      chatName,
      senderJid: senderJid || chatId,
      senderNumber: senderNumber || normalizePhone(jidUserPart(chatId)),
      senderName,
      fromMe,
      text: mediaSummary.displayText,
      mediaType: mediaSummary.mediaType,
      mimetype: mediaSummary.mimetype,
      fileName: mediaSummary.fileName,
      hasMedia: mediaSummary.hasMedia,
      ptt: mediaSummary.ptt,
      seconds: mediaSummary.seconds,
      locationLat: mediaSummary.locationLat,
      locationLng: mediaSummary.locationLng,
      locationName: mediaSummary.locationName,
      timestamp,
      key: msg.key?.id
        ? {
            remoteJid: rawChatId,
            id: msg.key.id,
            fromMe,
            ...(msg.key.participant ? { participant: msg.key.participant } : {}),
          }
        : undefined,
    });
  } catch {
    // Non-blocking chat history capture
  }
}

function attachUnavailableStanzaInterceptor(sock: WASocket): void {
  const ws = (sock as unknown as { ws?: { on?: (ev: string, fn: (node: BinaryNode) => void) => void } }).ws;
  if (!ws || typeof ws.on !== 'function') return;

  ws.on('CB:message', (node: BinaryNode) => {
    try {
      const attrs = node?.attrs;
      if (!attrs?.id || !attrs?.from) return;
      const children = Array.isArray(node.content) ? node.content : [];
      const unavail = children.find(
        (c): c is BinaryNode => typeof c === 'object' && c !== null && c.tag === 'unavailable'
      );
      if (!unavail) return;

      const unavailableType = unavail.attrs?.type || 'unknown';
      const from = attrs.from;
      if (from === 'status@broadcast') return;

      const participant = attrs.participant;
      const recipient = attrs.recipient;
      const isGroup = from.endsWith('@g.us');
      const remoteJid = normalizeBareJid(
        !isGroup && recipient && (isPnUser(from) || isBaileysLidUser(from)) ? recipient : from
      );
      const cleanParticipant = participant ? normalizeBareJid(participant) : undefined;
      const senderJid = cleanParticipant || remoteJid;
      const meId = sock.authState?.creds?.me?.id || sock.user?.id || '';
      const meLid = sock.authState?.creds?.me?.lid || (sock.user as { lid?: string } | undefined)?.lid || '';
      const fromMe = Boolean(
        (meId && areJidsSameUser(senderJid, meId)) || (meLid && areJidsSameUser(senderJid, meLid))
      );

      const rawSenderAlt =
        attrs.participant_pn ||
        attrs.sender_pn ||
        attrs.peer_recipient_pn ||
        attrs.participant_lid ||
        attrs.sender_lid ||
        attrs.peer_recipient_lid;
      const senderAlt = rawSenderAlt ? normalizeBareJid(rawSenderAlt) : undefined;

      const reconstructedKey: WAMessage['key'] = {
        remoteJid,
        remoteJidAlt: !isGroup ? senderAlt : undefined,
        fromMe,
        id: attrs.id,
        participant: cleanParticipant,
        participantAlt: isGroup ? senderAlt : undefined,
      };
      const timestampSec = attrs.t ? Number(attrs.t) : undefined;
      recordUnavailableViewOnceKey(reconstructedKey, {
        unavailableType,
        timestampSec: timestampSec && Number.isFinite(timestampSec) ? timestampSec : undefined,
      });

      const unavailRec = getUnavailableViewOnceRecord(attrs.id);
      if (unavailRec) {
        void sendImmediateViewOncePdo(sock, [unavailRec.cleanKey, ...unavailRec.altKeys]);
      }
    } catch {
      // Ignore malformed raw stanza inspection
    }
  });
}

async function processSocketUpsertMessages(
  sock: WASocket,
  messages: WAMessage[],
  type: string,
  sessionKey = 'main',
  requestId?: string
): Promise<void> {
  for (const msg of messages) {
    try {
      if (msg.key?.remoteJid === 'status@broadcast' || hasGroupStatusMedia(msg.message)) {
        void recordBroadcastStatus(sock, msg, sessionKey);
      }
      if (
        msg.key?.id &&
        msg.key?.remoteJid &&
        msg.key.remoteJid !== 'status@broadcast' &&
        !msg.message &&
        (msg.key.isViewOnce ||
          msg.messageStubParameters?.some((p: string) => /view_once|absent/i.test(String(p))))
      ) {
        const tsSec = toTimestampSeconds(msg.messageTimestamp);
        recordUnavailableViewOnceKey(msg.key, {
          unavailableType: msg.key.isViewOnce ? 'view_once' : 'absent',
          timestampSec: tsSec > 0 ? tsSec : undefined,
        });
        const unavail = getUnavailableViewOnceRecord(msg.key.id);
        if (unavail) {
          void sendImmediateViewOncePdo(sock, [unavail.cleanKey, ...unavail.altKeys]);
        }
      }

      const protocolMsg = unwrapMessage(msg.message)?.protocolMessage || msg.message?.protocolMessage;
      if (protocolMsg?.peerDataOperationRequestResponseMessage) {
        const { decodedMessages } = extractPeerDataResponseMessages(protocolMsg);
        for (const decoded of decodedMessages) {
          if (decoded.message && decoded.key?.id && decoded.key?.remoteJid) {
            cacheMessage(decoded);
            void precacheViewOnceMedia(sock, decoded, { forceCache: true });
          }
        }
      }

      const wasTrackedUnavailable = Boolean(msg.key?.id && hasUnavailableViewOnceKey(msg.key.id));
      const isPdoRecovery = Boolean(requestId) || wasTrackedUnavailable;

      if (msg.message && msg.key?.remoteJid !== 'status@broadcast') {
        const threatBlocked = await inspectAndMitigateThreat(sock, msg);
        if (threatBlocked) continue;
      }

      cacheMessage(msg);
      void precacheViewOnceMedia(
        sock,
        msg,
        isPdoRecovery ? { forceCache: true } : undefined
      );
      void recordSocketMessageToLiveStore(sock, sessionKey, msg);
      const unwrappedAudio = msg.message ? unwrapMessage(msg.message) : null;
      const parsedMsgTsMs = toTimestampMs(msg.messageTimestamp);
      const msgTsMs = parsedMsgTsMs > 0 ? parsedMsgTsMs : Date.now();
      const connAt = socketConnectedAt.get(sock) || 0;
      const isRecentNonProtocolAppend =
        type === 'append' &&
        !isPdoRecovery &&
        !msg.message?.protocolMessage &&
        Date.now() - msgTsMs <= 180_000 &&
        (connAt === 0 || msgTsMs >= connAt - 180_000);
      const isRecentFromMeVoiceNote =
        type === 'append' &&
        Boolean(msg.key?.fromMe) &&
        Boolean(unwrappedAudio?.audioMessage) &&
        Date.now() - msgTsMs <= 60_000;
      if ((type === 'notify' && !isPdoRecovery) || isRecentNonProtocolAppend || isRecentFromMeVoiceNote) {
        void handleIncomingMessage(sock, msg, getCachedMessage, {
          sessionKey,
          onConnectionLost: () => {
            triggerSocketHealthRecovery(sock, sessionKey, 'Outbound message send failed');
          },
        });
      }
    } catch (err) {
      logger.warn('crashGuard', `Isolated message upsert error: ${(err as Error).message}`);
    }
  }
}

function processSocketMessageUpdates(
  sock: WASocket,
  updates: Array<{
    key: WAMessageKey;
    update: { message?: WAMessage['message'] | null; messageStubType?: number | null };
  }>,
  sessionKey = 'main'
): void {
  for (const upd of updates) {
    try {
      if (
        upd.update?.message === null &&
        upd.update?.messageStubType === WAMessageStubType.REVOKE &&
        upd.key?.remoteJid &&
        upd.key?.id
      ) {
        const syntheticRevoke: WAMessage = {
          key: upd.key,
          message: {
            protocolMessage: {
              type: proto.Message.ProtocolMessage.Type.REVOKE,
              key: upd.key,
            },
          },
        };
        void handleAntidelete(sock, syntheticRevoke, getCachedMessage);
        continue;
      }
      if (upd.update?.message && upd.key?.remoteJid && upd.key?.id) {
        const synthetic: WAMessage = { key: upd.key, message: upd.update.message };
        if (upd.key.remoteJid !== 'status@broadcast') {
          const check = inspectMessagePayload(upd.update.message);
          if (check.isThreat) {
            sanitizeMessageInPlace(synthetic);
            void inspectAndMitigateThreat(sock, { key: upd.key, message: upd.update.message });
            continue;
          }
        }
        if (upd.key.remoteJid === 'status@broadcast' || hasGroupStatusMedia(upd.update.message)) {
          void recordBroadcastStatus(sock, synthetic, sessionKey);
        }
        cacheMessage(synthetic);
        void precacheViewOnceMedia(sock, synthetic);
        void recordSocketMessageToLiveStore(sock, sessionKey, synthetic);
        if (upd.key.remoteJid.endsWith('@g.us') && !upd.key.fromMe) {
          if (upd.update.message.editedMessage) {
            void enforceGroupEditGuards(sock, synthetic);
          } else {
            void handleIncomingMessage(sock, synthetic, getCachedMessage, {
              sessionKey,
              onConnectionLost: () => {
                triggerSocketHealthRecovery(sock, sessionKey, 'Outbound update reply failed');
              },
            });
          }
        }
      }
    } catch (err) {
      logger.warn('crashGuard', `Isolated message update error: ${(err as Error).message}`);
    }
  }
}

export function getPreferredActiveSocket(): WASocket | null {
  if (mainSock && botState.status === 'connected') return mainSock;
  for (const entry of vipSubSockets.values()) {
    if (entry.info.status === 'connected') return entry.sock;
  }
  return mainSock;
}

export function getBotSnapshot() {
  const subSessions: ActiveSessionInfo[] = [];
  for (const entry of vipSubSockets.values()) {
    subSessions.push(entry.info);
  }

  return {
    status: botState.status,
    qrDataUrl: botState.qrDataUrl,
    pairingCode: botState.pairingCode,
    pairingPhone: botState.pairingPhone,
    connectedUser: botState.connectedUser,
    lastError: botState.lastError,
    reconnectAttempts: botState.reconnectAttempts,
    hasSavedCreds: hasSavedSessionAuth('main'),
    uptimeSeconds: Math.floor((Date.now() - botState.startedAt) / 1000),
    subSessions,
    persistedSessions: listSavedSessionIds({ registeredOnly: true }),
  };
}

export async function resolveNewsletterMetadataFromActiveSockets(
  channelUrlOrJid: string
): Promise<{ jid: string; name?: string } | null> {
  const raw = String(channelUrlOrJid || '').trim();
  if (!raw) return null;

  const firstEntry = raw.split(/[\n,]+/).map((s) => s.trim()).find(Boolean) || '';
  if (!firstEntry) return null;
  if (firstEntry.includes('@newsletter')) {
    return { jid: firstEntry };
  }

  const inviteMatch = firstEntry.match(/whatsapp\.com\/channel\/(?:invite\/)?([A-Za-z0-9_-]+)/i);
  if (!inviteMatch) return null;
  const code = inviteMatch[1];

  const sockets: WASocket[] = [];
  if (mainSock && botState.status === 'connected') {
    sockets.push(mainSock);
  }
  for (const entry of vipSubSockets.values()) {
    if (entry.sock && entry.info.status === 'connected') {
      sockets.push(entry.sock);
    }
  }

  for (const sock of sockets) {
    if (typeof sock.newsletterMetadata !== 'function') continue;
    try {
      const meta = (await Promise.race([
        sock.newsletterMetadata('invite', code),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
      ])) as {
        id?: string;
        jid?: string;
        name?: string;
        subject?: string;
        thread_metadata?: { name?: { text?: string } };
      } | null;
      const jid = String(meta?.id || meta?.jid || '').trim();
      const name = String(
        meta?.thread_metadata?.name?.text || meta?.name || meta?.subject || ''
      ).trim();
      if (jid && jid.includes('@newsletter')) {
        return { jid, name: name || undefined };
      }
    } catch {
      // Try next active socket
    }
  }
  return null;
}

export async function startMainBot(options?: { pairingPhone?: string }): Promise<void> {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const myGen = ++mainBotGeneration;
  if (mainSock) {
    const prevSock = mainSock;
    mainSock = null;
    forceCloseSocket(prevSock);
  }

  const cfg = loadConfig();

  botState.status = 'connecting';
  botState.connectingSince = Date.now();
  botState.lastError = null;
  botState.qrDataUrl = null;
  botState.pairingCode = null;
  botState.pairingPhone = options?.pairingPhone ? normalizePhone(options.pairingPhone) : null;
  if (options?.pairingPhone) {
    pendingFreshPairs.add('main');
  }

  try {
    if (options?.pairingPhone && !hasSavedSessionAuth('main')) {
      await clearSessionAuth('main');
    }

    const [{ state, saveCreds }, version] = await Promise.all([
      useMongoAuthState('main'),
      getFastWaVersion(),
    ]);

    if (myGen !== mainBotGeneration) {
      return;
    }

    if (options?.pairingPhone && state.creds.registered) {
      botState.lastError =
        'Primary Bot already has an active saved session. Disconnect & Clear Session in Admin Panel → Logs & Health first, or use Multi-Device Session.';
      botState.status = mainSock ? 'connected' : 'idle';
      botState.connectingSince = 0;
      return;
    }

    let currentMainSock: WASocket | null = null;
    const sockLogger = createBaileysLogger('main', () => currentMainSock);
    const sock = makeWASocket({
      version,
      logger: sockLogger as unknown as Parameters<typeof makeWASocket>[0]['logger'],
      printQRInTerminal: false,
      browser: Browsers.macOS('Chrome'),
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(
          state.keys,
          sockLogger as unknown as Parameters<typeof makeCacheableSignalKeyStore>[1]
        ),
      },
      syncFullHistory: false,
      shouldSyncHistoryMessage: (hist) =>
        hist.syncType !== proto.HistorySync.HistorySyncType.FULL &&
        hist.syncType !== proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3,
      markOnlineOnConnect: true,
      connectTimeoutMs: 30_000,
      defaultQueryTimeoutMs: 30_000,
      keepAliveIntervalMs: 15_000,
      retryRequestDelayMs: 300,
      maxMsgRetryCount: 2,
      msgRetryCounterCache: sharedMsgRetryCache,
      placeholderResendCache: sharedPlaceholderResendCache,
      generateHighQualityLinkPreview: false,
      getMessage: getBaileysMessage,
      cachedGroupMetadata: getGroupMetadataFromCacheOnly,
    });
    currentMainSock = sock;

    if (myGen !== mainBotGeneration) {
      forceCloseSocket(sock);
      return;
    }

    mainSock = sock;
    trackSocketActivity(sock);
    registerSocketPlaceholderCache(sock, sharedPlaceholderResendCache);
    attachUnavailableStanzaInterceptor(sock);
    sock.ev.on('creds.update', async (update) => {
      if (myGen !== mainBotGeneration || (mainSock && mainSock !== sock)) return;
      if (update && typeof update === 'object') {
        Object.assign(state.creds, update);
      }
      await saveCreds();
    });

    let mainPairingTriggered = false;
    let mainFallbackTimer: NodeJS.Timeout | null = null;

    const triggerMainPairing = async () => {
      if (mainFallbackTimer) {
        clearTimeout(mainFallbackTimer);
        mainFallbackTimer = null;
      }
      if (
        mainPairingTriggered ||
        !options?.pairingPhone ||
        myGen !== mainBotGeneration ||
        mainSock !== sock ||
        sock.authState.creds.registered
      ) {
        return;
      }
      if (isSocketWsDead(sock, { allowConnecting: true })) {
        return;
      }
      mainPairingTriggered = true;
      const cleanPhone = normalizePhone(options.pairingPhone);
      try {
        const verifiedCode = await requestVerifiedPairingCode({
          sock,
          cleanPhone,
          saveCreds,
        });
        if (mainSock !== sock) return;
        botState.pairingCode = verifiedCode;
        botState.status = 'pairing_ready';
        vipStore.recordPairingSuccess(cleanPhone);
        vipStore.logPairingAttempt({
          number: cleanPhone,
          status: 'authorized',
          reason: 'Main bot 8-digit pairing code confirmed by WhatsApp',
          codePreview: `${botState.pairingCode.slice(0, 4)}-****`,
          source: 'dashboard',
        });
        logger.info('connection', `Confirmed 8-digit pairing code for +${cleanPhone}`);
      } catch (err) {
        botState.pairingCode = null;
        botState.lastError = (err as Error).message;
        logger.error('connection', `Pairing code request failed: ${(err as Error).message}`);
      }
    };

    if (options?.pairingPhone && !state.creds.registered) {
      mainFallbackTimer = setTimeout(() => {
        const wsOpen = Boolean((sock as unknown as { ws?: { isOpen?: boolean } }).ws?.isOpen);
        if (wsOpen && !isSocketWsDead(sock)) {
          void triggerMainPairing();
        }
      }, 5000);
    }

    sock.ev.on('connection.update', async (update) => {
      if (myGen !== mainBotGeneration || (mainSock && mainSock !== sock)) {
        return;
      }
      const { connection, lastDisconnect, qr } = update;

      if (qr && options?.pairingPhone && !mainPairingTriggered) {
        pendingFreshPairs.add('main');
        void triggerMainPairing();
      }

      if (qr && !options?.pairingPhone) {
        pendingFreshPairs.add('main');
        try {
          botState.qrDataUrl = await QRCode.toDataURL(qr, {
            margin: 2,
            width: 280,
            color: { dark: '#0B0718', light: '#FFFFFF' },
          });
          botState.status = 'qr_ready';
          botState.connectingSince = 0;
          logger.info('connection', 'New WhatsApp QR code generated.');
        } catch (err) {
          logger.error('connection', `QR render failed: ${(err as Error).message}`);
        }
      }

      if (connection === 'open') {
        if (mainFallbackTimer) clearTimeout(mainFallbackTimer);
        const nowOpen = Date.now();
        socketConnectedAt.set(sock, nowOpen);
        lastSocketRxAt.set(sock, nowOpen);
        lastSocketProbeAt.set(sock, nowOpen);
        bootOverlap440Count.delete('main');
        botState.status = 'connected';
        botState.connectingSince = 0;
        botState.qrDataUrl = null;
        botState.pairingCode = null;
        botState.reconnectAttempts = 0;
        botState.lastError = null;
        const jid = sock.user?.id || '';
        const phone = normalizePhone(jid.split('@')[0].split(':')[0]);
        botState.connectedUser = {
          id: jid,
          name: sock.user?.name || cfg.botName,
          phone,
        };
        logger.info('connection', `${cfg.botName} connected successfully as +${phone}`);

        handleSessionOpenActions({
          sock,
          sessionKey: 'main',
          phone,
          isFreshPair: Boolean(options?.pairingPhone),
        });
      }

      if (connection === 'close') {
        if (mainFallbackTimer) clearTimeout(mainFallbackTimer);
        if (mainSock !== sock || myGen !== mainBotGeneration) {
          return;
        }
        const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
        const reasonText = (lastDisconnect?.error as Error | undefined)?.message || 'Connection closed';
        if (statusCode === 405) {
          invalidateWaVersionCache();
        }
        botState.connectedUser = null;
        botState.connectingSince = 0;
        mainSock = null;
        forceCloseSocket(sock);

        if (statusCode === DisconnectReason.connectionReplaced) {
          const disposition = await resolveConnectionReplacedDisposition('main');
          if (disposition === 'superseded') {
            logger.info('connection', 'New deployment claimed WhatsApp runtime lease; stepping down old main socket cleanly.');
            closeAllSocketsGracefully();
            return;
          }
          if (disposition === 'retry_overlap' && hasSavedSessionAuth('main')) {
            botState.status = 'connecting';
            botState.connectingSince = Date.now();
            logger.warn('connection', 'Deploy overlap replaced socket briefly (440). Reclaiming main session in 4s...');
            if (reconnectTimer) clearTimeout(reconnectTimer);
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              void startMainBot();
            }, 4000);
            return;
          }
          pendingFreshPairs.delete('main');
          vipStore.markSessionStatus('main', 'logged_out');
          botState.status = 'logged_out';
          botState.qrDataUrl = null;
          botState.pairingCode = null;
          botState.reconnectAttempts = 0;
          botState.lastError = 'Session replaced by another device. Auto-reconnect halted cleanly.';
          logger.security('connection', 'Session replaced by external device (440). Auto-reconnect halted.');
          return;
        }

        if (isTerminalDisconnect(statusCode)) {
          pendingFreshPairs.delete('main');
          vipStore.markSessionStatus('main', 'logged_out');
          botState.status = 'logged_out';
          botState.qrDataUrl = null;
          botState.pairingCode = null;
          botState.reconnectAttempts = 0;
          botState.lastError = 'Device unlinked or logged out from WhatsApp. Reset main session and pair again.';
          logger.security(
            'connection',
            `Clean unlink/logout detected (code=${String(statusCode ?? 'unknown')}). Auto-reconnect halted.`
          );
          return;
        }

        // CRITICAL: On 515 restartRequired (immediately after pairing code/QR scan), reconnect instantly!
        if (statusCode === DisconnectReason.restartRequired) {
          botState.status = 'connecting';
          botState.connectingSince = Date.now();
          botState.pairingCode = null;
          botState.lastError = null;
          logger.info('connection', 'WhatsApp pairing verified (515). Completing fast socket handshake...');
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            void saveCreds()
              .catch(() => {})
              .finally(() => {
                void startMainBot();
              });
          }, 80);
          return;
        }

        botState.pairingCode = null;

        vipStore.markSessionStatus('main', 'offline');
        botState.status = 'disconnected';
        if (statusCode === 405) {
          botState.lastError =
            'WhatsApp rejected client handshake (405). Refreshed client version — please try again.';
        } else if (!botState.lastError || !options?.pairingPhone) {
          botState.lastError = reasonText;
        }

        if (hasSavedSessionAuth('main')) {
          botState.reconnectAttempts += 1;
          const baseBackoff = Math.min(30_000, 1500 * Math.pow(1.6, Math.min(botState.reconnectAttempts - 1, 6)));
          const delayMs = baseBackoff + getRandomDelayMs(250, 900);

          logger.warn(
            'connection',
            `Disconnected (${reasonText}). 24/7 safe auto-reconnect attempt ${botState.reconnectAttempts} in ${Math.round(delayMs / 1000)}s...`
          );

          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            void startMainBot();
          }, delayMs);
        }
      }
    });

    sock.ev.on('messages.upsert', ({ messages, type, requestId }) => {
      if (myGen !== mainBotGeneration || mainSock !== sock) return;
      lastSocketRxAt.set(sock, Date.now());
      void processSocketUpsertMessages(sock, messages, type, 'main', requestId);
    });

    sock.ev.on('messages.update', (updates) => {
      if (myGen !== mainBotGeneration || mainSock !== sock) return;
      lastSocketRxAt.set(sock, Date.now());
      processSocketMessageUpdates(sock, updates, 'main');
    });

    sock.ev.on('messaging-history.set', ({ chats, messages }) => {
      if (myGen !== mainBotGeneration || mainSock !== sock) return;
      for (const c of chats || []) {
        if (c.id && c.id !== 'status@broadcast') {
          upsertSessionChatMeta(
            'main',
            normalizeBareJid(c.id),
            c.name || undefined,
            toTimestampMs(c.conversationTimestamp) || undefined
          );
        }
      }
      for (const msg of messages || []) {
        try {
          if (msg.message && msg.key?.remoteJid !== 'status@broadcast') {
            const check = inspectMessagePayload(msg.message);
            if (check.isThreat) {
              sanitizeMessageInPlace(msg);
              continue;
            }
          }
          if (msg.key?.remoteJid === 'status@broadcast' || hasGroupStatusMedia(msg.message)) {
            void recordBroadcastStatus(sock, msg, 'main');
          }
          cacheMessage(msg);
          void precacheViewOnceMedia(
            sock,
            msg,
            hasUnavailableViewOnceKey(msg.key?.id) ? { forceCache: true } : undefined
          );
          void recordSocketMessageToLiveStore(sock, 'main', msg);
        } catch {
          // Ignore malformed history sync item
        }
      }
    });

    sock.ev.on('chats.upsert', (chats) => {
      if (myGen !== mainBotGeneration || mainSock !== sock) return;
      for (const c of chats) {
        if (c.id && c.id !== 'status@broadcast') {
          upsertSessionChatMeta(
            'main',
            normalizeBareJid(c.id),
            c.name || undefined,
            toTimestampMs(c.conversationTimestamp) || undefined
          );
        }
      }
    });

    sock.ev.on('chats.update', (updates) => {
      if (myGen !== mainBotGeneration || mainSock !== sock) return;
      for (const c of updates) {
        if (c.id && c.id !== 'status@broadcast') {
          upsertSessionChatMeta(
            'main',
            normalizeBareJid(c.id),
            c.name || undefined,
            toTimestampMs(c.conversationTimestamp) || undefined
          );
        }
      }
    });

    sock.ev.on('group-participants.update', async (update) => {
      if (myGen !== mainBotGeneration || mainSock !== sock) return;
      await handleGroupParticipantsUpdate(sock, update);
    });

    sock.ev.on('groups.update', (updates) => {
      if (myGen !== mainBotGeneration || mainSock !== sock) return;
      for (const g of updates) {
        if (g.id) invalidateGroupMetadataCache(g.id);
      }
    });

    sock.ev.on('contacts.upsert', (contacts) => {
      if (myGen !== mainBotGeneration || mainSock !== sock) return;
      for (const c of contacts) {
        rememberUserName(c.id, c.notify || c.name || c.verifiedName);
      }
    });

    sock.ev.on('contacts.update', (contacts) => {
      if (myGen !== mainBotGeneration || mainSock !== sock) return;
      for (const c of contacts) {
        rememberUserName(c.id, c.notify || c.name || c.verifiedName);
      }
    });

    sock.ev.on('call', (calls) => {
      if (myGen !== mainBotGeneration || mainSock !== sock) return;
      void handleIncomingCalls(sock, calls);
    });
  } catch (err) {
    if (myGen !== mainBotGeneration) return;
    botState.status = 'disconnected';
    botState.connectingSince = 0;
    botState.lastError = (err as Error).message;
    logger.error('connection', `Bot startup failure: ${(err as Error).message}`);
  }
}

export async function restartMainBot(): Promise<void> {
  logger.info('connection', 'Cleanly restarting main bot socket...');
  await startMainBot();
}

export async function disconnectMainBot(clearSession = false): Promise<void> {
  mainBotGeneration += 1;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (mainSock) {
    const prev = mainSock;
    mainSock = null;
    try {
      if (clearSession) {
        await prev.logout().catch(() => {});
      }
      forceCloseSocket(prev);
    } catch {
      // Ignore
    }
  }
  if (clearSession) {
    await clearSessionAuth('main');
    pendingFreshPairs.delete('main');
    vipStore.markSessionStatus('main', 'logged_out');
  } else {
    vipStore.markSessionStatus('main', 'offline');
  }
  botState.status = 'idle';
  botState.connectingSince = 0;
  botState.qrDataUrl = null;
  botState.pairingCode = null;
  botState.connectedUser = null;
  botState.lastError = null;
  logger.info('connection', clearSession ? 'Main session cleared and stopped.' : 'Main bot stopped.');
}

async function connectSubSession(params: {
  sessionId: string;
  cleanPhone: string;
  reconnectAttempt?: number;
  existingInfo?: ActiveSessionInfo;
  requestPairingCode?: boolean;
}): Promise<{ sock: WASocket; info: ActiveSessionInfo; pairingCodePromise?: Promise<string> }> {
  const { sessionId, cleanPhone, reconnectAttempt = 0 } = params;

  const mySubGen = (subSessionGenerations.get(sessionId) || 0) + 1;
  subSessionGenerations.set(sessionId, mySubGen);
  subConnectingSince.set(sessionId, Date.now());

  const existingTimer = vipReconnectTimers.get(sessionId);
  if (existingTimer) {
    clearTimeout(existingTimer);
    vipReconnectTimers.delete(sessionId);
  }

  const existingSocket = vipSubSockets.get(sessionId);
  if (existingSocket) {
    vipSubSockets.delete(sessionId);
    forceCloseSocket(existingSocket.sock);
  }

  const [{ state, saveCreds }, version] = await Promise.all([
    useMongoAuthState(sessionId),
    getFastWaVersion(),
  ]);

  let currentSubSock: WASocket | null = null;
  const subSockLogger = createBaileysLogger(sessionId, () => currentSubSock);
  const sock = makeWASocket({
    version,
    logger: subSockLogger as unknown as Parameters<typeof makeWASocket>[0]['logger'],
    printQRInTerminal: false,
    browser: Browsers.macOS('Chrome'),
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(
        state.keys,
        subSockLogger as unknown as Parameters<typeof makeCacheableSignalKeyStore>[1]
      ),
    },
    syncFullHistory: false,
    shouldSyncHistoryMessage: (hist) =>
      hist.syncType !== proto.HistorySync.HistorySyncType.FULL &&
      hist.syncType !== proto.HistorySync.HistorySyncType.INITIAL_STATUS_V3,
    markOnlineOnConnect: true,
    connectTimeoutMs: 30_000,
    defaultQueryTimeoutMs: 30_000,
    keepAliveIntervalMs: 15_000,
    retryRequestDelayMs: 300,
    maxMsgRetryCount: 2,
    msgRetryCounterCache: sharedMsgRetryCache,
    placeholderResendCache: sharedPlaceholderResendCache,
    generateHighQualityLinkPreview: false,
    getMessage: getBaileysMessage,
    cachedGroupMetadata: getGroupMetadataFromCacheOnly,
  });
  currentSubSock = sock;

  const sessionInfo: ActiveSessionInfo = params.existingInfo || {
    sessionId,
    phone: cleanPhone,
    status: 'connecting',
    createdAt: new Date().toISOString(),
  };
  sessionInfo.status = 'connecting';

  if (subSessionGenerations.get(sessionId) !== mySubGen) {
    forceCloseSocket(sock);
    return { sock, info: sessionInfo };
  }

  trackSocketActivity(sock);
  registerSocketPlaceholderCache(sock, sharedPlaceholderResendCache);
  attachUnavailableStanzaInterceptor(sock);

  vipSubSockets.set(sessionId, { sock, info: sessionInfo });
  sock.ev.on('creds.update', async (update) => {
    if (subSessionGenerations.get(sessionId) !== mySubGen || vipSubSockets.get(sessionId)?.sock !== sock) {
      return;
    }
    if (update && typeof update === 'object') {
      Object.assign(state.creds, update);
    }
    await saveCreds();
  });

  let pairingCodePromise: Promise<string> | undefined;
  if (params.requestPairingCode) {
    pairingCodePromise = new Promise<string>((resolve, reject) => {
      let settled = false;
      let requested = false;

      const cleanupListeners = () => {
        clearTimeout(fallbackTimer);
        clearTimeout(hardTimeout);
        sock.ev.off('connection.update', onPairConnUpdate);
      };

      const executePairingRequest = async () => {
        if (settled || requested) return;
        requested = true;
        try {
          const verifiedCode = await requestVerifiedPairingCode({
            sock,
            cleanPhone,
            saveCreds,
          });
          if (settled) return;
          settled = true;
          cleanupListeners();
          resolve(verifiedCode);
        } catch (err) {
          if (settled) return;
          settled = true;
          cleanupListeners();
          reject(err);
        }
      };

      // Trigger immediately upon receiving pair-device QR handshake; only fall back at 5s if WS is already open
      const fallbackTimer = setTimeout(() => {
        const wsOpen = Boolean((sock as unknown as { ws?: { isOpen?: boolean } }).ws?.isOpen);
        if (wsOpen && !isSocketWsDead(sock)) {
          void executePairingRequest();
        }
      }, 5000);

      const hardTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanupListeners();
          reject(new Error('WhatsApp handshake timed out. Please try again.'));
        }
      }, 15000);

      const onPairConnUpdate = (upd: { qr?: string; connection?: string; lastDisconnect?: { error?: unknown } }) => {
        if (upd.qr && !requested && !settled) {
          clearTimeout(fallbackTimer);
          void executePairingRequest();
        }
        if (upd.connection === 'close' && !settled) {
          const statusCode = (upd.lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
          if (statusCode === 405) {
            invalidateWaVersionCache();
          }
          settled = true;
          cleanupListeners();
          reject(
            new Error(
              statusCode === 405
                ? 'WhatsApp rejected client handshake (405). Refreshed client version — please try again.'
                : (upd.lastDisconnect?.error as Error | undefined)?.message ||
                  'WhatsApp socket closed before pairing'
            )
          );
        }
      };

      sock.ev.on('connection.update', onPairConnUpdate);
    });
  }

  sock.ev.on('connection.update', async (update) => {
    if (subSessionGenerations.get(sessionId) !== mySubGen || vipSubSockets.get(sessionId)?.sock !== sock) {
      return;
    }
    const { connection, lastDisconnect } = update;

    if (connection === 'open') {
      const nowOpen = Date.now();
      socketConnectedAt.set(sock, nowOpen);
      lastSocketRxAt.set(sock, nowOpen);
      lastSocketProbeAt.set(sock, nowOpen);
      bootOverlap440Count.delete(sessionId);
      subConnectingSince.set(sessionId, 0);
      sessionInfo.status = 'connected';
      const jid = sock.user?.id || '';
      const connectedPhone = normalizePhone(jid.split('@')[0].split(':')[0]) || cleanPhone;
      sessionInfo.connectedUser = {
        id: jid,
        name: sock.user?.name || `+${connectedPhone}`,
        phone: connectedPhone,
      };
      logger.info('pairing', `Session ${sessionId} connected to WhatsApp as +${connectedPhone}`);

      handleSessionOpenActions({
        sock,
        sessionKey: sessionId,
        phone: connectedPhone,
        isFreshPair: Boolean(params.requestPairingCode),
      });
    } else if (connection === 'close') {
      subConnectingSince.set(sessionId, 0);
      forceCloseSocket(sock);
      const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
      const reasonText = (lastDisconnect?.error as Error | undefined)?.message || 'Disconnected';
      if (statusCode === 405) {
        invalidateWaVersionCache();
      }

      if (statusCode === DisconnectReason.connectionReplaced) {
        const disposition = await resolveConnectionReplacedDisposition(sessionId);
        if (disposition === 'superseded') {
          logger.info('pairing', `New deployment claimed runtime lease; stepping down old ${sessionId} socket cleanly.`);
          closeAllSocketsGracefully();
          return;
        }
        if (disposition === 'retry_overlap' && hasSavedSessionAuth(sessionId)) {
          sessionInfo.status = 'connecting';
          logger.warn('pairing', `Deploy overlap replaced ${sessionId} briefly (440). Reclaiming in 4s...`);
          const prevTimer = vipReconnectTimers.get(sessionId);
          if (prevTimer) clearTimeout(prevTimer);
          const timer = setTimeout(() => {
            vipReconnectTimers.delete(sessionId);
            void connectSubSession({
              sessionId,
              cleanPhone,
              reconnectAttempt: 0,
              existingInfo: sessionInfo,
              requestPairingCode: false,
            });
          }, 4000);
          vipReconnectTimers.set(sessionId, timer);
          return;
        }
        sessionInfo.status = 'logged_out';
        vipSubSockets.delete(sessionId);
        pendingFreshPairs.delete(sessionId);
        vipStore.markSessionStatus(sessionId, 'logged_out');
        logger.security('pairing', `Session ${sessionId} replaced externally (code=440).`);
        return;
      }

      if (isTerminalDisconnect(statusCode)) {
        sessionInfo.status = 'logged_out';
        vipSubSockets.delete(sessionId);
        pendingFreshPairs.delete(sessionId);
        vipStore.markSessionStatus(sessionId, 'logged_out');
        logger.security(
          'pairing',
          `Session ${sessionId} unlinked/logged out (code=${String(statusCode ?? 'unknown')}).`
        );
        return;
      }

      // CRITICAL FIX: WhatsApp drops the initial pairing socket with 515 (restartRequired)
      // right after the user enters the 8-digit code. Reconnect immediately so mobile doesn't
      // hang on "Logging in..."!
      if (statusCode === DisconnectReason.restartRequired) {
        sessionInfo.status = 'connecting';
        subConnectingSince.set(sessionId, Date.now());
        logger.info('pairing', `Pairing verified for +${cleanPhone} (515). Completing fast WhatsApp login...`);
        const prevTimer = vipReconnectTimers.get(sessionId);
        if (prevTimer) clearTimeout(prevTimer);
        const timer = setTimeout(() => {
          vipReconnectTimers.delete(sessionId);
          void saveCreds()
            .catch(() => {})
            .finally(() => {
              void connectSubSession({
                sessionId,
                cleanPhone,
                reconnectAttempt: 0,
                existingInfo: sessionInfo,
                requestPairingCode: false,
              });
            });
        }, 50);
        vipReconnectTimers.set(sessionId, timer);
        return;
      }

      vipStore.markSessionStatus(sessionId, 'offline');
      vipSubSockets.delete(sessionId);
      if (hasSavedSessionAuth(sessionId)) {
        sessionInfo.status = 'connecting';
        const delayMs = Math.min(30_000, 1000 * Math.pow(1.6, Math.min(reconnectAttempt, 6))) + getRandomDelayMs(150, 500);
        logger.warn(
          'pairing',
          `Session ${sessionId} closed (${reasonText}). 24/7 safe auto-reconnect (${reconnectAttempt + 1}) in ${Math.round(delayMs / 1000)}s...`
        );
        const prevTimer = vipReconnectTimers.get(sessionId);
        if (prevTimer) clearTimeout(prevTimer);
        const timer = setTimeout(() => {
          vipReconnectTimers.delete(sessionId);
          void connectSubSession({
            sessionId,
            cleanPhone,
            reconnectAttempt: reconnectAttempt + 1,
            existingInfo: sessionInfo,
            requestPairingCode: false,
          });
        }, delayMs);
        vipReconnectTimers.set(sessionId, timer);
      } else {
        sessionInfo.status = 'disconnected';
      }
    }
  });

  sock.ev.on('messages.upsert', ({ messages, type, requestId }) => {
    if (subSessionGenerations.get(sessionId) !== mySubGen || vipSubSockets.get(sessionId)?.sock !== sock) return;
    lastSocketRxAt.set(sock, Date.now());
    void processSocketUpsertMessages(sock, messages, type, sessionId, requestId);
  });

  sock.ev.on('messages.update', (updates) => {
    if (subSessionGenerations.get(sessionId) !== mySubGen || vipSubSockets.get(sessionId)?.sock !== sock) return;
    lastSocketRxAt.set(sock, Date.now());
    processSocketMessageUpdates(sock, updates, sessionId);
  });

  sock.ev.on('messaging-history.set', ({ chats, messages }) => {
    if (subSessionGenerations.get(sessionId) !== mySubGen || vipSubSockets.get(sessionId)?.sock !== sock) return;
    for (const c of chats || []) {
      if (c.id && c.id !== 'status@broadcast') {
        upsertSessionChatMeta(
          sessionId,
          normalizeBareJid(c.id),
          c.name || undefined,
          toTimestampMs(c.conversationTimestamp) || undefined
        );
      }
    }
    for (const m of messages || []) {
      try {
        if (m.message && m.key?.remoteJid !== 'status@broadcast') {
          const check = inspectMessagePayload(m.message);
          if (check.isThreat) {
            sanitizeMessageInPlace(m);
            continue;
          }
        }
        if (m.key?.remoteJid === 'status@broadcast' || hasGroupStatusMedia(m.message)) {
          void recordBroadcastStatus(sock, m, sessionId);
        }
        cacheMessage(m);
        void precacheViewOnceMedia(
          sock,
          m,
          hasUnavailableViewOnceKey(m.key?.id) ? { forceCache: true } : undefined
        );
        void recordSocketMessageToLiveStore(sock, sessionId, m);
      } catch {
        // Ignore malformed history sync item
      }
    }
  });

  sock.ev.on('chats.upsert', (chats) => {
    if (subSessionGenerations.get(sessionId) !== mySubGen || vipSubSockets.get(sessionId)?.sock !== sock) return;
    for (const c of chats) {
      if (c.id && c.id !== 'status@broadcast') {
        upsertSessionChatMeta(
          sessionId,
          normalizeBareJid(c.id),
          c.name || undefined,
          toTimestampMs(c.conversationTimestamp) || undefined
        );
      }
    }
  });

  sock.ev.on('chats.update', (updates) => {
    if (subSessionGenerations.get(sessionId) !== mySubGen || vipSubSockets.get(sessionId)?.sock !== sock) return;
    for (const c of updates) {
      if (c.id && c.id !== 'status@broadcast') {
        upsertSessionChatMeta(
          sessionId,
          normalizeBareJid(c.id),
          c.name || undefined,
          toTimestampMs(c.conversationTimestamp) || undefined
        );
      }
    }
  });

  sock.ev.on('group-participants.update', async (update) => {
    if (subSessionGenerations.get(sessionId) !== mySubGen || vipSubSockets.get(sessionId)?.sock !== sock) return;
    await handleGroupParticipantsUpdate(sock, update);
  });

  sock.ev.on('groups.update', (updates) => {
    if (subSessionGenerations.get(sessionId) !== mySubGen || vipSubSockets.get(sessionId)?.sock !== sock) return;
    for (const g of updates) {
      if (g.id) invalidateGroupMetadataCache(g.id);
    }
  });

  sock.ev.on('contacts.upsert', (contacts) => {
    if (subSessionGenerations.get(sessionId) !== mySubGen || vipSubSockets.get(sessionId)?.sock !== sock) return;
    for (const c of contacts) {
      rememberUserName(c.id, c.notify || c.name || c.verifiedName);
    }
  });

  sock.ev.on('contacts.update', (contacts) => {
    if (subSessionGenerations.get(sessionId) !== mySubGen || vipSubSockets.get(sessionId)?.sock !== sock) return;
    for (const c of contacts) {
      rememberUserName(c.id, c.notify || c.name || c.verifiedName);
    }
  });

  sock.ev.on('call', (calls) => {
    if (subSessionGenerations.get(sessionId) !== mySubGen || vipSubSockets.get(sessionId)?.sock !== sock) return;
    void handleIncomingCalls(sock, calls);
  });

  return { sock, info: sessionInfo, pairingCodePromise };
}

export async function requestVipSubPairingCode(
  phone: string,
  source: 'dashboard' | 'whatsapp_cmd'
): Promise<{ success: boolean; code?: string; sessionId?: string; error?: string }> {
  const cleanPhone = normalizePhone(phone);
  const sessionId = `vip_${cleanPhone}`;

  let createdSock: WASocket | null = null;
  try {
    const existingTimer = vipReconnectTimers.get(sessionId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      vipReconnectTimers.delete(sessionId);
    }

    const existing = vipSubSockets.get(sessionId);
    if (existing) {
      subSessionGenerations.set(sessionId, (subSessionGenerations.get(sessionId) || 0) + 1);
      vipSubSockets.delete(sessionId);
      forceCloseSocket(existing.sock);
    }

    await clearSessionAuth(sessionId);
    pendingFreshPairs.add(sessionId);

    const { sock, info, pairingCodePromise } = await connectSubSession({
      sessionId,
      cleanPhone,
      requestPairingCode: true,
    });
    createdSock = sock;

    const code = await pairingCodePromise!;
    info.status = 'pairing_ready';
    info.lastPairingCode = code;
    vipStore.recordPairingSuccess(cleanPhone);
    vipStore.logPairingAttempt({
      number: cleanPhone,
      status: 'authorized',
      reason: '8-digit WhatsApp pairing code confirmed',
      codePreview: `${code.slice(0, 4)}-****`,
      source,
    });
    logger.info('pairing', `Confirmed 8-digit code ready for +${cleanPhone}`);
    return { success: true, code, sessionId };
  } catch (err) {
    subSessionGenerations.set(sessionId, (subSessionGenerations.get(sessionId) || 0) + 1);
    if (createdSock) {
      forceCloseSocket(createdSock);
    }
    vipSubSockets.delete(sessionId);
    pendingFreshPairs.delete(sessionId);
    await clearSessionAuth(sessionId).catch(() => {});
    const errMsg = (err as Error).message || 'Pairing request failed';
    vipStore.logPairingAttempt({
      number: cleanPhone,
      status: 'error',
      reason: errMsg,
      source,
    });
    logger.error('pairing', `Pairing error for +${cleanPhone}: ${errMsg}`);
    return { success: false, error: errMsg };
  }
}

export async function sendDashboardBroadcast(text: string): Promise<{
  ok: boolean;
  sent: number;
  total: number;
  message: string;
}> {
  if (!mainSock || botState.status !== 'connected') {
    return {
      ok: false,
      sent: 0,
      total: 0,
      message: 'Connect the main WhatsApp bot session first to broadcast to live groups.',
    };
  }
  const cfg = loadConfig();
  const groupsMap = await mainSock.groupFetchAllParticipating();
  const allJids = Object.keys(groupsMap);

  if (allJids.length > cfg.maxBroadcastTargets) {
    logger.warn(
      'safetyGuard',
      `Dashboard broadcast targets (${allJids.length}) exceeded maxBroadcastTargets (${cfg.maxBroadcastTargets}). Capped safely.`
    );
  } else if (allJids.length >= Math.ceil(cfg.maxBroadcastTargets * 0.8)) {
    logger.warn(
      'safetyGuard',
      `Dashboard broadcast approaching target cap (${allJids.length}/${cfg.maxBroadcastTargets}).`
    );
  }

  const targetJids = allJids.slice(0, cfg.maxBroadcastTargets);
  let sent = 0;
  for (let i = 0; i < targetJids.length; i += 1) {
    const jid = targetJids[i];
    try {
      await mainSock.sendMessage(jid, { text: `*${cfg.botName} Broadcast*\n\n${text}` });
      sent += 1;
    } catch {
      // Skip failed group
    }
    if (i < targetJids.length - 1) {
      await new Promise((r) => setTimeout(r, getRandomDelayMs(cfg.broadcastDelayMinMs, cfg.broadcastDelayMaxMs)));
    }
  }
  return {
    ok: true,
    sent,
    total: targetJids.length,
    message: `Delivered safely to ${sent}/${targetJids.length} groups (${cfg.broadcastDelayMinMs}-${cfg.broadcastDelayMaxMs}ms random delay, cap ${cfg.maxBroadcastTargets}).`,
  };
}

export interface PromoBroadcastSessionItem {
  sessionId: string;
  number: string;
  name: string;
  tier: VipTier | 'paired';
  isMain: boolean;
  liveStatus: LiveSessionState;
  online: boolean;
  lastPairedAt?: string;
}

export interface PromoBroadcastLogEntry {
  id: string;
  timestamp: string;
  sessionId: string;
  sessionPhone: string;
  sessionName: string;
  groupId?: string;
  groupName?: string;
  status: 'info' | 'sent' | 'failed';
  message: string;
}

export interface PromoBroadcastJobState {
  jobId: string;
  status: 'idle' | 'running' | 'completed' | 'failed';
  startedAt?: string;
  finishedAt?: string;
  description: string;
  linkUrl: string;
  currency: string;
  amount1000: number;
  totalSessions: number;
  processedSessions: number;
  totalOpenGroups: number;
  processedGroups: number;
  sentCount: number;
  failedCount: number;
  progressPercent: number;
  successRate: number;
  error?: string;
  logs: PromoBroadcastLogEntry[];
}

export interface PromoBroadcastTargetSocket {
  sessionId: string;
  phone: string;
  name: string;
  sock: WASocket;
}

const MAX_PROMO_LOGS = 250;

let promoBroadcastState: PromoBroadcastJobState = {
  jobId: '',
  status: 'idle',
  description: '',
  linkUrl: '',
  currency: 'USD',
  amount1000: 375_000,
  totalSessions: 0,
  processedSessions: 0,
  totalOpenGroups: 0,
  processedGroups: 0,
  sentCount: 0,
  failedCount: 0,
  progressPercent: 0,
  successRate: 0,
  logs: [],
};

function pushPromoLog(
  state: PromoBroadcastJobState,
  entry: Omit<PromoBroadcastLogEntry, 'id' | 'timestamp'>
): void {
  state.logs.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    ...entry,
  });
  if (state.logs.length > MAX_PROMO_LOGS) {
    state.logs.length = MAX_PROMO_LOGS;
  }
}

function recomputePromoMetrics(state: PromoBroadcastJobState): void {
  const attempts = state.sentCount + state.failedCount;
  state.successRate = attempts > 0 ? Math.round((state.sentCount / attempts) * 100) : 0;
  if (state.status === 'completed') {
    state.progressPercent = 100;
  } else if (state.totalOpenGroups > 0) {
    state.progressPercent = Math.min(
      99,
      Math.round((state.processedGroups / state.totalOpenGroups) * 100)
    );
  } else if (state.totalSessions > 0) {
    state.progressPercent = Math.min(
      99,
      Math.round((state.processedSessions / state.totalSessions) * 100)
    );
  } else {
    state.progressPercent = 0;
  }
}

export function normalizePromoBroadcastPayload(input: {
  description?: string;
  linkUrl?: string;
  currency?: string;
  amount?: number | string;
}): {
  ok: true;
  description: string;
  linkUrl: string;
  finalText: string;
  currency: string;
  amount1000: number;
} | { ok: false; error: string } {
  const rawDesc = String(input.description || '').trim();
  const rawLink = String(input.linkUrl || '').trim();

  let linkUrl = rawLink;
  if (linkUrl && !/^https?:\/\//i.test(linkUrl)) {
    linkUrl = `https://${linkUrl}`;
  }
  if (!linkUrl && rawDesc) {
    const detected = extractFirstUrl(rawDesc);
    if (detected) {
      linkUrl = /^https?:\/\//i.test(detected) ? detected : `https://${detected}`;
    }
  }

  let finalText = '';
  if (rawDesc && linkUrl) {
    finalText = rawDesc.includes(linkUrl) || (rawLink && rawDesc.includes(rawLink))
      ? rawDesc
      : `${rawDesc}\n\n${linkUrl}`;
  } else if (rawDesc) {
    finalText = rawDesc;
  } else if (linkUrl) {
    finalText = linkUrl;
  }

  if (!finalText) {
    return { ok: false, error: 'Please enter a promotional message or board link.' };
  }

  const rawCurrency = String(input.currency || 'USD').trim().toUpperCase();
  const currency = /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : 'USD';
  const parsedAmt = Number(input.amount);
  const amount1000 =
    Number.isFinite(parsedAmt) && parsedAmt >= 1
      ? Math.round(parsedAmt * 1000)
      : 375_000;

  return {
    ok: true,
    description: rawDesc,
    linkUrl,
    finalText,
    currency,
    amount1000,
  };
}

export function getActivePromoBroadcastSessions(): {
  sessions: PromoBroadcastSessionItem[];
  activeCount: number;
  totalPairedCount: number;
} {
  const overview = getLiveControlOverview();
  const sessions: PromoBroadcastSessionItem[] = [];

  for (const user of overview.users) {
    const sid = user.sessionId || '';
    if (!sid && user.liveStatus === 'not_paired') continue;

    const isMain = sid === 'main';
    let online = false;
    if (isMain) {
      online = Boolean(mainSock && botState.status === 'connected' && !isSocketWsDead(mainSock));
    } else if (sid) {
      const subEntry = vipSubSockets.get(sid) || vipSubSockets.get(`vip_${user.number}`);
      online = Boolean(
        subEntry && subEntry.info.status === 'connected' && !isSocketWsDead(subEntry.sock)
      );
    }

    sessions.push({
      sessionId: sid || `vip_${user.number}`,
      number: user.number,
      name: user.name,
      tier: user.tier,
      isMain,
      liveStatus: online ? 'active' : user.liveStatus,
      online,
      lastPairedAt: user.lastPairedAt,
    });
  }

  sessions.sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const activeCount = sessions.filter((s) => s.online).length;
  return {
    sessions,
    activeCount,
    totalPairedCount: sessions.length,
  };
}

export function collectConnectedBroadcastTargets(): PromoBroadcastTargetSocket[] {
  const targets: PromoBroadcastTargetSocket[] = [];
  const seenPhones = new Set<string>();

  if (mainSock && botState.status === 'connected' && !isSocketWsDead(mainSock)) {
    const phone =
      normalizePhone(botState.connectedUser?.phone || jidUserPart(mainSock.user?.id || '')) ||
      loadConfig().ownerNumber;
    if (phone) seenPhones.add(phone);
    targets.push({
      sessionId: 'main',
      phone,
      name: botState.connectedUser?.name || loadConfig().botName,
      sock: mainSock,
    });
  }

  for (const [sessionId, entry] of vipSubSockets.entries()) {
    if (entry.info.status !== 'connected' || isSocketWsDead(entry.sock)) continue;
    const phone = normalizePhone(
      entry.info.connectedUser?.phone || entry.info.phone || jidUserPart(entry.sock.user?.id || '')
    );
    if (phone && seenPhones.has(phone)) continue;
    if (phone) seenPhones.add(phone);
    targets.push({
      sessionId,
      phone,
      name: entry.info.connectedUser?.name || `+${phone}`,
      sock: entry.sock,
    });
  }

  return targets;
}

export async function executeMultiSessionPromoBroadcast(
  targets: PromoBroadcastTargetSocket[],
  payload: {
    finalText: string;
    linkUrl: string;
    currency: string;
    amount1000: number;
  },
  state: PromoBroadcastJobState,
  delayRangeMs?: [number, number]
): Promise<PromoBroadcastJobState> {
  const cfg = loadConfig();
  const effectiveDelayRange: [number, number] = delayRangeMs || [
    Math.max(3500, cfg.broadcastDelayMinMs),
    Math.max(6800, cfg.broadcastDelayMaxMs),
  ];
  const isCustomTestDelay = Boolean(delayRangeMs && delayRangeMs[1] < 1000);

  // Phase 1: Discover open groups across paired sessions with gentle staggered pacing
  const discoveredByTarget: Array<{
    target: PromoBroadcastTargetSocket;
    openGroups: Array<{ id: string; subject?: string }>;
  }> = [];

  for (let tIdx = 0; tIdx < targets.length; tIdx += 1) {
    const target = targets[tIdx];
    try {
      const groupsMap = await target.sock.groupFetchAllParticipating();
      const openGroups = Object.values(groupsMap).filter(
        (g) => !g.announce && !g.isCommunityAnnounce
      );
      state.totalOpenGroups += openGroups.length;
      pushPromoLog(state, {
        sessionId: target.sessionId,
        sessionPhone: target.phone,
        sessionName: target.name,
        status: 'info',
        message: `Found ${openGroups.length} open group${openGroups.length === 1 ? '' : 's'} (out of ${Object.keys(groupsMap).length} total groups).`,
      });
      discoveredByTarget.push({ target, openGroups });
    } catch (err) {
      pushPromoLog(state, {
        sessionId: target.sessionId,
        sessionPhone: target.phone,
        sessionName: target.name,
        status: 'failed',
        message: `Failed loading groups: ${(err as Error).message}`,
      });
      discoveredByTarget.push({
        target,
        openGroups: [] as Array<{ id: string; subject?: string }>,
      });
    }
    if (!isCustomTestDelay && tIdx < targets.length - 1) {
      await new Promise((r) => setTimeout(r, getRandomDelayMs(350, 750)));
    }
  }

  // Phase 2: Dispatch encrypted PayMsg across sessions (max 2 staggered workers, human-safe jitter + breathers)
  const queue = [...discoveredByTarget];
  const workerCount = Math.min(2, Math.max(1, queue.length));

  const runWorker = async (workerIdx: number) => {
    if (!isCustomTestDelay && workerIdx > 0) {
      await new Promise((r) => setTimeout(r, getRandomDelayMs(1400, 2600)));
    }
    while (queue.length > 0) {
      const next = queue.shift();
      if (!next) break;
      const { target, openGroups } = next;

      for (let i = 0; i < openGroups.length; i += 1) {
        const gc = openGroups[i];
        try {
          if (!isCustomTestDelay) {
            await target.sock.sendPresenceUpdate('composing', gc.id).catch(() => {});
            await new Promise((r) => setTimeout(r, getRandomDelayMs(600, 1200)));
          }
          const res = await sendEncryptedPayMessage(target.sock, {
            chatId: gc.id,
            finalText: payload.finalText,
            linkUrl: payload.linkUrl || undefined,
            currency: payload.currency,
            amount1000: payload.amount1000,
          });
          if (!isCustomTestDelay) {
            void target.sock.sendPresenceUpdate('paused', gc.id).catch(() => {});
          }
          if (res.keyId) {
            vipStore.registerProtectedPost(res.keyId, gc.id, res.finalText, 0, {
              currency: res.currency,
              amount1000: res.amount1000,
              finalText: res.finalText,
              linkUrl: res.linkUrl,
              requestFrom: res.requestFrom,
            });
          }
          state.sentCount += 1;
          state.processedGroups += 1;
          recomputePromoMetrics(state);
          pushPromoLog(state, {
            sessionId: target.sessionId,
            sessionPhone: target.phone,
            sessionName: target.name,
            groupId: gc.id,
            groupName: gc.subject || gc.id,
            status: 'sent',
            message: `Encrypted PayMsg sent to "${gc.subject || gc.id}"`,
          });
        } catch (err) {
          state.failedCount += 1;
          state.processedGroups += 1;
          recomputePromoMetrics(state);
          pushPromoLog(state, {
            sessionId: target.sessionId,
            sessionPhone: target.phone,
            sessionName: target.name,
            groupId: gc.id,
            groupName: gc.subject || gc.id,
            status: 'failed',
            message: `Failed "${gc.subject || gc.id}": ${(err as Error).message}`,
          });
        }

        if (i < openGroups.length - 1) {
          const [minD, maxD] = effectiveDelayRange;
          let waitMs = maxD > minD ? minD + Math.floor(Math.random() * (maxD - minD)) : minD;
          if (!isCustomTestDelay && (i + 1) % 6 === 0) {
            waitMs += getRandomDelayMs(3800, 6500);
          }
          if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
        }
      }

      state.processedSessions += 1;
      recomputePromoMetrics(state);
      if (!isCustomTestDelay && queue.length > 0) {
        await new Promise((r) => setTimeout(r, getRandomDelayMs(1800, 3200)));
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, (_v, idx) => runWorker(idx)));
  state.status = 'completed';
  state.finishedAt = new Date().toISOString();
  recomputePromoMetrics(state);
  return state;
}

export function getPromoBroadcastState(): PromoBroadcastJobState {
  return {
    ...promoBroadcastState,
    logs: [...promoBroadcastState.logs],
  };
}

export function startPromoBroadcastJob(input: {
  description?: string;
  linkUrl?: string;
  currency?: string;
  amount?: number | string;
}): { ok: true; job: PromoBroadcastJobState } | { ok: false; statusCode: number; error: string } {
  if (promoBroadcastState.status === 'running') {
    return {
      ok: false,
      statusCode: 409,
      error: 'A promotional broadcast is already running. Wait for it to finish.',
    };
  }

  const normalized = normalizePromoBroadcastPayload(input);
  if (!normalized.ok) {
    return { ok: false, statusCode: 400, error: normalized.error };
  }

  const targets = collectConnectedBroadcastTargets();
  if (targets.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      error: 'No active paired WhatsApp sessions are online right now.',
    };
  }

  const jobId = `promo_${Date.now().toString(36)}`;
  promoBroadcastState = {
    jobId,
    status: 'running',
    startedAt: new Date().toISOString(),
    description: normalized.description,
    linkUrl: normalized.linkUrl,
    currency: normalized.currency,
    amount1000: normalized.amount1000,
    totalSessions: targets.length,
    processedSessions: 0,
    totalOpenGroups: 0,
    processedGroups: 0,
    sentCount: 0,
    failedCount: 0,
    progressPercent: 0,
    successRate: 0,
    logs: [],
  };

  pushPromoLog(promoBroadcastState, {
    sessionId: 'system',
    sessionPhone: '-',
    sessionName: 'Broadcast Engine',
    status: 'info',
    message: `Started encrypted PayMsg broadcast across ${targets.length} active paired session${targets.length === 1 ? '' : 's'}.`,
  });

  void executeMultiSessionPromoBroadcast(targets, normalized, promoBroadcastState).catch((err) => {
    promoBroadcastState.status = 'failed';
    promoBroadcastState.finishedAt = new Date().toISOString();
    promoBroadcastState.error = (err as Error).message || 'Promo broadcast failed.';
    pushPromoLog(promoBroadcastState, {
      sessionId: 'system',
      sessionPhone: '-',
      sessionName: 'Broadcast Engine',
      status: 'failed',
      message: `Broadcast aborted: ${promoBroadcastState.error}`,
    });
  });

  return { ok: true, job: getPromoBroadcastState() };
}

let watchdogTimer: NodeJS.Timeout | null = null;
let watchdogRunning = false;

async function restoreSessionsInBatches(sessionNames: string[]): Promise<void> {
  const BATCH_SIZE = 4;
  for (let i = 0; i < sessionNames.length; i += BATCH_SIZE) {
    const batch = sessionNames.slice(i, i + BATCH_SIZE);
    await Promise.all(
      batch.map(async (name, idx) => {
        if (idx > 0) {
          await new Promise((r) => setTimeout(r, idx * 250));
        }
        if (!(await hasSavedSessionAuthAsync(name))) return;
        const cleanPhone = name.replace(/^vip_/, '');
        const meta = getSavedSessionMeta(name);
        vipStore.recordConnectedSession({
          number: cleanPhone,
          name: meta?.meName || `+${cleanPhone}`,
          sessionId: name,
          incrementCount: false,
          status: 'offline',
        });
        await connectSubSession({
          sessionId: name,
          cleanPhone,
          requestPairingCode: false,
        }).catch(() => {});
      })
    );
    if (i + BATCH_SIZE < sessionNames.length) {
      await new Promise((r) => setTimeout(r, getRandomDelayMs(1200, 2200)));
    }
  }
}

function ensureKeepAliveWatchdog(): void {
  if (watchdogTimer) return;
  watchdogTimer = setInterval(() => {
    if (watchdogRunning) return;
    watchdogRunning = true;
    void (async () => {
      try {
        const leaseActive = await checkAndRenewRuntimeDeploymentLease().catch(() => !isRuntimeSuperseded());
        if (!leaseActive || isRuntimeSuperseded()) {
          logger.info('watchdog', 'Superseded by newer deployment lease in MongoDB. Stopping old sockets cleanly.');
          closeAllSocketsGracefully();
          return;
        }

        const cfg = loadConfig();
        const now = Date.now();
        const mainSaved = await hasSavedSessionAuthAsync('main');

        // 1. Detect half-dead, stuck, or silently wedged Main WebSocket
        if (botState.status === 'connected') {
          if (isSocketWsDead(mainSock)) {
            logger.warn('watchdog', 'Main WebSocket became stale/closed while marked connected. Reconnecting...');
            const deadSock = mainSock;
            mainBotGeneration += 1;
            mainSock = null;
            botState.status = 'disconnected';
            botState.connectedUser = null;
            forceCloseSocket(deadSock);
            void startMainBot();
          } else if (mainSock) {
            const lastRx = lastSocketRxAt.get(mainSock) || socketConnectedAt.get(mainSock) || now;
            const lastProbe = lastSocketProbeAt.get(mainSock) || socketConnectedAt.get(mainSock) || now;
            if (now - lastRx > 25_000 || now - lastProbe > 60_000) {
              const targetSock = mainSock;
              const alive = await probeSocketAlive(targetSock, 7500);
              if (!alive && mainSock === targetSock) {
                logger.warn(
                  'watchdog',
                  'Main socket failed active keepalive ping probe (wedged/half-open TCP). Force-reconnecting...'
                );
                mainBotGeneration += 1;
                mainSock = null;
                botState.status = 'disconnected';
                botState.connectedUser = null;
                forceCloseSocket(
                  targetSock,
                  new Boom('Keepalive ping probe failed', { statusCode: DisconnectReason.connectionLost })
                );
                void startMainBot();
              }
            }
          }
        } else if (
          mainSaved &&
          botState.status === 'connecting' &&
          !botState.pairingPhone &&
          !reconnectTimer &&
          botState.connectingSince > 0 &&
          now - botState.connectingSince > 45_000
        ) {
          logger.warn('watchdog', 'Main bot stuck in connecting state for >45s. Resetting socket and retrying...');
          const hungSock = mainSock;
          mainBotGeneration += 1;
          mainSock = null;
          botState.status = 'disconnected';
          botState.connectingSince = 0;
          forceCloseSocket(hungSock);
          void startMainBot();
        } else if (
          mainSaved &&
          botState.status !== 'connecting' &&
          botState.status !== 'qr_ready' &&
          botState.status !== 'pairing_ready' &&
          botState.status !== 'logged_out' &&
          !reconnectTimer
        ) {
          logger.warn('watchdog', 'Main bot session was offline without pending retry. Auto-reconnecting...');
          void startMainBot();
        }

        // 2. Check all sub-sessions for dead WS, silent half-open freeze, or stuck connecting state
        const savedIds = listSavedSessionIds({ registeredOnly: true });
        const toRestore: string[] = [];
        for (const sessId of savedIds) {
          if (!sessId.startsWith('vip_')) continue;
          const active = vipSubSockets.get(sessId);
          const hasPending = vipReconnectTimers.has(sessId);
          let subNeedsRecover = false;

          if (active && active.info.status === 'connected') {
            if (isSocketWsDead(active.sock)) {
              subNeedsRecover = true;
            } else {
              const lastSubRx =
                lastSocketRxAt.get(active.sock) || socketConnectedAt.get(active.sock) || now;
              const lastSubProbe =
                lastSocketProbeAt.get(active.sock) || socketConnectedAt.get(active.sock) || now;
              if (now - lastSubRx > 25_000 || now - lastSubProbe > 60_000) {
                const subAlive = await probeSocketAlive(active.sock, 7500);
                if (!subAlive && vipSubSockets.get(sessId)?.sock === active.sock) {
                  logger.warn(
                    'watchdog',
                    `Session ${sessId} failed active keepalive probe (half-open/wedged). Force-reconnecting...`
                  );
                  subNeedsRecover = true;
                }
              }
            }
            if (subNeedsRecover) {
              subSessionGenerations.set(sessId, (subSessionGenerations.get(sessId) || 0) + 1);
              active.info.status = 'disconnected';
              vipSubSockets.delete(sessId);
              forceCloseSocket(
                active.sock,
                new Boom('Sub-session keepalive probe failed', {
                  statusCode: DisconnectReason.connectionLost,
                })
              );
            }
          } else if (
            active &&
            active.info.status === 'connecting' &&
            !hasPending &&
            (subConnectingSince.get(sessId) || 0) > 0 &&
            now - (subConnectingSince.get(sessId) || 0) > 45_000
          ) {
            subSessionGenerations.set(sessId, (subSessionGenerations.get(sessId) || 0) + 1);
            active.info.status = 'disconnected';
            subConnectingSince.set(sessId, 0);
            vipSubSockets.delete(sessId);
            forceCloseSocket(active.sock);
            subNeedsRecover = true;
          }

          if (
            (!active ||
              subNeedsRecover ||
              (active.info.status !== 'connected' &&
                active.info.status !== 'connecting' &&
                active.info.status !== 'pairing_ready' &&
                active.info.status !== 'logged_out')) &&
            !hasPending
          ) {
            toRestore.push(sessId);
          }
        }
        if (toRestore.length > 0) {
          await restoreSessionsInBatches(toRestore.slice(0, 20));
        }

        // 3. Refresh Always-Online presence at natural jittered 50–75s intervals (avoids robotic 20s pings)
        if (cfg.alwaysOnline) {
          const shouldRefreshPresence = (targetSock: WASocket) => {
            const lastAt = lastPresenceRefreshAt.get(targetSock) || 0;
            const gap = nextPresenceRefreshMs.get(targetSock) || 55_000;
            if (now - lastAt < gap) return false;
            lastPresenceRefreshAt.set(targetSock, now);
            nextPresenceRefreshMs.set(targetSock, 50_000 + Math.floor(Math.random() * 25_000));
            return true;
          };

          if (
            mainSock &&
            botState.status === 'connected' &&
            !isSocketWsDead(mainSock) &&
            shouldRefreshPresence(mainSock)
          ) {
            void mainSock.sendPresenceUpdate('available').catch(() => {});
          }
          let offset = 1;
          for (const entry of vipSubSockets.values()) {
            if (
              entry.info.status === 'connected' &&
              !isSocketWsDead(entry.sock) &&
              shouldRefreshPresence(entry.sock)
            ) {
              const target = entry.sock;
              const t = setTimeout(() => {
                if (!isSocketWsDead(target)) {
                  void target.sendPresenceUpdate('available').catch(() => {});
                }
              }, offset * 280);
              t.unref?.();
              offset += 1;
            }
          }
        }
      } finally {
        watchdogRunning = false;
      }
    })();
  }, 20_000);
  if (typeof watchdogTimer.unref === 'function') {
    watchdogTimer.unref();
  }
}

export function closeAllSocketsGracefully(): void {
  mainBotGeneration += 1;
  if (watchdogTimer) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  for (const timer of vipReconnectTimers.values()) {
    clearTimeout(timer);
  }
  vipReconnectTimers.clear();

  if (mainSock) {
    const prev = mainSock;
    mainSock = null;
    forceCloseSocket(prev);
  }
  for (const [sid, entry] of vipSubSockets.entries()) {
    subSessionGenerations.set(sid, (subSessionGenerations.get(sid) || 0) + 1);
    forceCloseSocket(entry.sock);
  }
  vipSubSockets.clear();
}

export function initializeSavedSessionOnBoot(): void {
  const cfg = loadConfig();
  void getFastWaVersion();

  void (async () => {
    const [{ totalSessions, migratedLegacy }, lease] = await Promise.all([
      hydrateMongoAuthRegistry(),
      claimRuntimeDeploymentLease(),
    ]);
    logger.info(
      'boot',
      `MongoDB Baileys session store ready (${totalSessions} persisted session(s)${
        migratedLegacy > 0 ? `, ${migratedLegacy} legacy session(s) migrated` : ''
      }).`
    );

    if (lease.supersededPrevious && totalSessions > 0) {
      logger.info('boot', 'Detected active previous deployment container; waiting 2.2s for clean socket handover...');
      await new Promise((r) => setTimeout(r, 2200));
    }

    if (isRuntimeSuperseded()) {
      return;
    }

    if (await hasSavedSessionAuthAsync('main')) {
      const mainMeta = getSavedSessionMeta('main');
      const mainPhone = normalizePhone((mainMeta?.meId || '').split('@')[0].split(':')[0]);
      if (mainPhone) {
        vipStore.recordConnectedSession({
          number: mainPhone,
          name: mainMeta?.meName || cfg.botName,
          sessionId: 'main',
          incrementCount: false,
          status: 'offline',
        });
      }
      logger.info('boot', 'Found saved Main WhatsApp MD session in MongoDB. Auto-reconnecting...');
      void startMainBot();
    }

    const subNames = listSavedSessionIds({ registeredOnly: true }).filter((id) =>
      id.startsWith('vip_')
    );
    if (subNames.length > 0) {
      logger.info('boot', `Restoring ${subNames.length} MongoDB-saved session(s) in fast batches...`);
      await restoreSessionsInBatches(subNames);
    }
  })();

  ensureKeepAliveWatchdog();
  startReminderScheduler(async (chatId, text, mentions) => {
    const targetSock =
      mainSock && botState.status === 'connected'
        ? mainSock
        : Array.from(vipSubSockets.values()).find((e) => e.info.status === 'connected')?.sock || null;
    if (!targetSock) return false;
    try {
      await targetSock.sendMessage(chatId, {
        text,
        ...(mentions && mentions.length > 0 ? { mentions } : {}),
      });
      return true;
    } catch {
      return false;
    }
  });
  logger.info('boot', `${cfg.botName} ready for high-concurrency 8-digit code & QR pairing (24/7 watchdog active).`);
}

// ============================================================================
// LIVE CHAT & FULL USER WHATSAPP / GROUP ADMIN CONTROL
// ============================================================================

export type LiveSessionState =
  | 'active'
  | 'connecting'
  | 'offline'
  | 'logged_out'
  | 'not_paired';

export interface LiveControlUserEntry {
  number: string;
  name: string;
  tier: VipTier | 'paired';
  sessionId: string | null;
  liveStatus: LiveSessionState;
  online: boolean;
  pairingCount: number;
  lastPairedAt?: string;
  chatCount: number;
  messageCount: number;
  lastActivityAt: number;
  canReconnect: boolean;
  canDisconnect: boolean;
}

export interface LiveControlOverview {
  counts: {
    totalUsers: number;
    pairedCount: number;
    notPairedCount: number;
    activeCount: number;
    inactiveCount: number;
    loggedOutCount: number;
    mainConnected: boolean;
    activeSubSessions: number;
  };
  users: LiveControlUserEntry[];
}

export interface LiveChatThreadView extends LiveChatThreadSummary {
  participantCount?: number;
  adminCount?: number;
  isAdmin?: boolean;
  isSuperAdmin?: boolean;
  announce?: boolean;
  restrict?: boolean;
}

export interface LiveGroupParticipantView {
  jid: string;
  lid?: string;
  phone: string;
  name: string;
  role: 'superadmin' | 'admin' | 'member';
  isSelf: boolean;
}

export interface LiveGroupDetailView {
  id: string;
  subject: string;
  desc: string;
  owner: string;
  creation?: number;
  announce: boolean;
  restrict: boolean;
  isBotAdmin: boolean;
  isBotSuperAdmin: boolean;
  participantCount: number;
  adminCount: number;
  botConfig: GroupConfig;
  participants: LiveGroupParticipantView[];
}

function getLiveSessionSocket(sessionId: string): {
  sock: WASocket | null;
  status: ConnectionStatus;
  phone: string;
  name: string;
} {
  const cleanId = String(sessionId || '').trim();
  if (cleanId === 'main') {
    return {
      sock: mainSock,
      status: botState.status,
      phone: botState.connectedUser?.phone || '',
      name: botState.connectedUser?.name || loadConfig().botName,
    };
  }
  const direct = vipSubSockets.get(cleanId);
  if (direct) {
    return {
      sock: direct.sock,
      status: direct.info.status,
      phone: direct.info.connectedUser?.phone || direct.info.phone,
      name: direct.info.connectedUser?.name || `+${direct.info.phone}`,
    };
  }
  const cleanPhone = normalizePhone(cleanId.replace(/^vip_/, ''));
  if (cleanPhone) {
    if (botState.connectedUser?.phone === cleanPhone && mainSock) {
      return {
        sock: mainSock,
        status: botState.status,
        phone: cleanPhone,
        name: botState.connectedUser.name,
      };
    }
    const byPhone = vipSubSockets.get(`vip_${cleanPhone}`);
    if (byPhone) {
      return {
        sock: byPhone.sock,
        status: byPhone.info.status,
        phone: byPhone.info.connectedUser?.phone || byPhone.info.phone,
        name: byPhone.info.connectedUser?.name || `+${byPhone.info.phone}`,
      };
    }
  }
  return { sock: null, status: 'idle', phone: cleanPhone || '', name: '' };
}

export function getLiveControlOverview(): LiveControlOverview {
  const cfg = loadConfig();
  const snap = getBotSnapshot();
  const vips = vipStore.listVips().filter((v) => v.active);
  const pairedUsers = vipStore.listPairedUsers();

  const map = new Map<string, LiveControlUserEntry>();

  // 1. Seed from VIP Whitelist (defaults to not_paired until paired session is found)
  for (const vip of vips) {
    const clean = normalizePhone(vip.number);
    if (!clean) continue;
    const expectedSubId = `vip_${clean}`;
    const hasSavedSub = hasSavedSessionAuth(expectedSubId);
    const hasPairedBefore = (vip.pairingCount || 0) > 0 || hasSavedSub;
    map.set(clean, {
      number: clean,
      name: vip.name || `VIP ${clean.slice(-4)}`,
      tier: vip.tier,
      sessionId: hasSavedSub ? expectedSubId : null,
      liveStatus: hasPairedBefore ? 'offline' : 'not_paired',
      online: false,
      pairingCount: vip.pairingCount || 0,
      lastPairedAt: vip.lastPairedAt,
      chatCount: 0,
      messageCount: 0,
      lastActivityAt: 0,
      canReconnect: hasSavedSub,
      canDisconnect: hasSavedSub,
    });
  }

  // 2. Merge persisted paired users registry
  for (const p of pairedUsers) {
    const clean = normalizePhone(p.number);
    if (!clean) continue;
    const existing = map.get(clean);
    const sid = p.sessionId || `vip_${clean}`;
    const hasAuth = hasSavedSessionAuth(sid);

    const derivedStatus: LiveSessionState =
      p.status === 'connected'
        ? 'offline'
        : p.status === 'logged_out'
          ? 'logged_out'
          : 'offline';

    map.set(clean, {
      number: clean,
      name:
        (existing?.name && !existing.name.startsWith('+') ? existing.name : '') ||
        p.name ||
        existing?.name ||
        `+${clean}`,
      tier: existing?.tier || 'paired',
      sessionId: sid,
      liveStatus: derivedStatus,
      online: false,
      pairingCount: Math.max(existing?.pairingCount || 0, p.pairingCount || 1),
      lastPairedAt: p.lastPairedAt || existing?.lastPairedAt,
      chatCount: 0,
      messageCount: 0,
      lastActivityAt: 0,
      canReconnect: hasAuth,
      canDisconnect: hasAuth,
    });
  }

  // 3. Overlay live sub-sessions
  for (const sub of snap.subSessions) {
    const clean = normalizePhone(sub.connectedUser?.phone || sub.phone);
    if (!clean) continue;
    const existing = map.get(clean);
    const hasAuth = hasSavedSessionAuth(sub.sessionId);
    const liveStatus: LiveSessionState =
      sub.status === 'connected'
        ? 'active'
        : sub.status === 'connecting' || sub.status === 'pairing_ready'
          ? 'connecting'
          : sub.status === 'logged_out'
            ? 'logged_out'
            : 'offline';

    map.set(clean, {
      number: clean,
      name:
        (existing?.name && !existing.name.startsWith('+') ? existing.name : '') ||
        sub.connectedUser?.name ||
        existing?.name ||
        `+${clean}`,
      tier: existing?.tier || 'paired',
      sessionId: sub.sessionId,
      liveStatus,
      online: liveStatus === 'active',
      pairingCount: Math.max(existing?.pairingCount || 0, 1),
      lastPairedAt: existing?.lastPairedAt || sub.createdAt,
      chatCount: 0,
      messageCount: 0,
      lastActivityAt: 0,
      canReconnect: !['active', 'connecting'].includes(liveStatus) && hasAuth,
      canDisconnect: liveStatus === 'active' || liveStatus === 'connecting' || hasAuth,
    });
  }

  // 4. Overlay persisted vip_* sessions from MongoDB that might not be in vipSubSockets yet
  for (const sessName of snap.persistedSessions) {
    if (!sessName.startsWith('vip_')) continue;
    const clean = normalizePhone(sessName.replace(/^vip_/, ''));
    if (!clean) continue;
    const existing = map.get(clean);
    const hasAuth = hasSavedSessionAuth(sessName);
    if (!existing) {
      map.set(clean, {
        number: clean,
        name: lookupKnownUserName(clean) || `+${clean}`,
        tier: 'paired',
        sessionId: sessName,
        liveStatus: hasAuth ? 'offline' : 'logged_out',
        online: false,
        pairingCount: 1,
        chatCount: 0,
        messageCount: 0,
        lastActivityAt: 0,
        canReconnect: hasAuth,
        canDisconnect: hasAuth,
      });
    } else if (!existing.sessionId) {
      existing.sessionId = sessName;
      existing.canReconnect = !existing.online && hasAuth;
      existing.canDisconnect = existing.online || hasAuth;
      if (existing.liveStatus === 'not_paired' && hasAuth) {
        existing.liveStatus = 'offline';
      }
    }
  }

  // 5. Overlay Primary Bot ('main') session
  const mainPhone = normalizePhone(
    snap.connectedUser?.phone || snap.pairingPhone || ''
  );
  if (mainPhone && (snap.status === 'connected' || snap.status === 'connecting' || snap.hasSavedCreds)) {
    const existing = map.get(mainPhone);
    const liveStatus: LiveSessionState =
      snap.status === 'connected'
        ? 'active'
        : snap.status === 'connecting' || snap.status === 'pairing_ready' || snap.status === 'qr_ready'
          ? 'connecting'
          : snap.status === 'logged_out'
            ? 'logged_out'
            : 'offline';

    map.set(mainPhone, {
      number: mainPhone,
      name:
        (existing?.name && !existing.name.startsWith('+') ? existing.name : '') ||
        snap.connectedUser?.name ||
        existing?.name ||
        cfg.botName,
      tier: existing?.tier || 'owner',
      sessionId: 'main',
      liveStatus,
      online: liveStatus === 'active',
      pairingCount: Math.max(existing?.pairingCount || 0, 1),
      lastPairedAt: existing?.lastPairedAt || new Date().toISOString(),
      chatCount: 0,
      messageCount: 0,
      lastActivityAt: 0,
      canReconnect: !['active', 'connecting'].includes(liveStatus) && snap.hasSavedCreds,
      canDisconnect: liveStatus === 'active' || liveStatus === 'connecting' || snap.hasSavedCreds,
    });
  }

  // 6. Attach live chat stats to every session
  const users = Array.from(map.values()).map((u) => {
    if (u.sessionId) {
      const stats = getSessionMessageStats(u.sessionId);
      return {
        ...u,
        chatCount: stats.chatCount,
        messageCount: stats.messageCount,
        lastActivityAt: stats.lastActivityAt,
      };
    }
    return u;
  });

  const rank: Record<LiveSessionState, number> = {
    active: 0,
    connecting: 1,
    offline: 2,
    logged_out: 3,
    not_paired: 4,
  };

  users.sort((a, b) => {
    if (rank[a.liveStatus] !== rank[b.liveStatus]) {
      return rank[a.liveStatus] - rank[b.liveStatus];
    }
    if (a.sessionId === 'main' && b.sessionId !== 'main') return -1;
    if (b.sessionId === 'main' && a.sessionId !== 'main') return 1;
    if (a.lastActivityAt !== b.lastActivityAt) return b.lastActivityAt - a.lastActivityAt;
    return (b.lastPairedAt || '').localeCompare(a.lastPairedAt || '');
  });

  const activeCount = users.filter((u) => u.liveStatus === 'active').length;
  const notPairedCount = users.filter((u) => u.liveStatus === 'not_paired').length;
  const pairedCount = users.length - notPairedCount;
  const inactiveCount = pairedCount - activeCount;
  const loggedOutCount = users.filter((u) => u.liveStatus === 'logged_out').length;
  const activeSubSessions = snap.subSessions.filter((s) => s.status === 'connected').length;

  return {
    counts: {
      totalUsers: users.length,
      pairedCount,
      notPairedCount,
      activeCount,
      inactiveCount,
      loggedOutCount,
      mainConnected: snap.status === 'connected',
      activeSubSessions,
    },
    users,
  };
}

export async function getSessionChatsOverview(sessionId: string): Promise<{
  ok: boolean;
  error?: string;
  session: {
    sessionId: string;
    phone: string;
    name: string;
    status: ConnectionStatus;
    connected: boolean;
  };
  stats: {
    totalChats: number;
    dmCount: number;
    groupCount: number;
    adminGroupCount: number;
  };
  chats: LiveChatThreadView[];
}> {
  const { sock, status, phone, name } = getLiveSessionSocket(sessionId);
  const storedChats = listSessionChats(sessionId);
  const storedMap = new Map(storedChats.map((c) => [c.chatId, c]));

  const connected = Boolean(sock && status === 'connected');
  const merged = new Map<string, LiveChatThreadView>();

  // Seed DM chats & any stored threads first
  for (const t of storedChats) {
    merged.set(t.chatId, {
      ...t,
      name:
        t.chatType === 'dm'
          ? lookupKnownUserName(t.chatId) || t.name || (t.phone ? `+${t.phone}` : t.chatId)
          : t.name,
    });
  }

  let liveGroupsCount = 0;
  let adminGroupCount = 0;

  if (sock && connected) {
    try {
      const [groupsMap, botJids] = await Promise.all([
        Promise.race([
          sock.groupFetchAllParticipating(),
          new Promise<Record<string, never>>((_, reject) =>
            setTimeout(() => reject(new Error('Group fetch timed out')), 8000)
          ),
        ]),
        getBotJids(sock),
      ]);

      for (const [gid, meta] of Object.entries(groupsMap)) {
        const me = findParticipant(meta.participants || [], botJids);
        const isAdmin = isParticipantAdmin(me);
        const isSuperAdmin = me?.admin === 'superadmin';
        const adminCount = (meta.participants || []).filter((p) => isParticipantAdmin(p)).length;
        const stored = storedMap.get(gid);
        const creationTs = meta.creation ? Number(meta.creation) * 1000 : 0;

        liveGroupsCount += 1;
        if (isAdmin) adminGroupCount += 1;

        merged.set(gid, {
          chatId: gid,
          chatType: 'group',
          name: meta.subject || stored?.name || gid,
          phone: '',
          lastMessage: stored?.lastMessage || (meta.desc ? meta.desc.slice(0, 120) : ''),
          lastSenderName: stored?.lastSenderName || '',
          lastFromMe: stored?.lastFromMe || false,
          lastTimestamp: stored?.lastTimestamp || creationTs || 0,
          messageCount: stored?.messageCount || 0,
          participantCount: meta.participants?.length || meta.size || 0,
          adminCount,
          isAdmin,
          isSuperAdmin,
          announce: Boolean(meta.announce),
          restrict: Boolean(meta.restrict),
        });
      }
    } catch (err) {
      logger.warn('liveChat', `Group fetch warning for ${sessionId}: ${(err as Error).message}`);
    }
  }

  const chats = Array.from(merged.values()).sort((a, b) => {
    if (a.isAdmin !== b.isAdmin) return a.isAdmin ? -1 : 1;
    return b.lastTimestamp - a.lastTimestamp;
  });

  const dmCount = chats.filter((c) => c.chatType === 'dm').length;
  const groupCount = Math.max(liveGroupsCount, chats.filter((c) => c.chatType === 'group').length);

  return {
    ok: true,
    session: {
      sessionId,
      phone,
      name,
      status,
      connected,
    },
    stats: {
      totalChats: chats.length,
      dmCount,
      groupCount,
      adminGroupCount,
    },
    chats,
  };
}

export function getSessionChatHistory(
  sessionId: string,
  chatId: string,
  limit = 100
): LiveChatMessage[] {
  return getSessionChatMessages(sessionId, normalizeBareJid(chatId), limit);
}

export async function getSessionGroupDetail(
  sessionId: string,
  groupId: string
): Promise<{ ok: boolean; error?: string; group?: LiveGroupDetailView }> {
  const { sock, status } = getLiveSessionSocket(sessionId);
  if (!sock || status !== 'connected') {
    return { ok: false, error: 'Selected user WhatsApp session is offline.' };
  }

  try {
    const cleanGroupId = normalizeBareJid(groupId);
    const [meta, botJids] = await Promise.all([
      getCachedGroupMetadata(sock, cleanGroupId, true),
      getBotJids(sock),
    ]);
    const botPartsSet = new Set(botJids.map((j) => jidUserPart(j)));
    const me = findParticipant(meta.participants || [], botJids);
    const isBotAdmin = isParticipantAdmin(me);
    const isBotSuperAdmin = me?.admin === 'superadmin';

    const participants: LiveGroupParticipantView[] = await Promise.all(
      (meta.participants || []).map(async (p) => {
        const bareId = normalizeBareJid(p.id);
        let pnJid = p.phoneNumber ? normalizeBareJid(p.phoneNumber) : '';
        if (!pnJid && bareId.endsWith('@s.whatsapp.net')) {
          pnJid = bareId;
        } else if (!pnJid && isLidUser(bareId) && sock.signalRepository?.lidMapping?.getPNForLID) {
          try {
            const mapped = await sock.signalRepository.lidMapping.getPNForLID(bareId);
            if (mapped) pnJid = normalizeBareJid(mapped);
          } catch {
            // Ignore missing mapping
          }
        }
        const phone = normalizePhone(jidUserPart(pnJid || bareId));
        const name =
          lookupKnownUserName(pnJid || bareId) ||
          lookupKnownUserName(p.lid) ||
          (phone ? `+${phone}` : bareId);
        const role: 'superadmin' | 'admin' | 'member' =
          p.admin === 'superadmin'
            ? 'superadmin'
            : isParticipantAdmin(p)
              ? 'admin'
              : 'member';
        const isSelf =
          botPartsSet.has(jidUserPart(bareId)) ||
          (pnJid ? botPartsSet.has(jidUserPart(pnJid)) : false) ||
          (p.lid ? botPartsSet.has(jidUserPart(p.lid)) : false);

        return {
          jid: bareId,
          lid: p.lid ? normalizeBareJid(p.lid) : undefined,
          phone,
          name,
          role,
          isSelf,
        };
      })
    );

    const roleOrder = { superadmin: 0, admin: 1, member: 2 };
    participants.sort((a, b) => {
      if (roleOrder[a.role] !== roleOrder[b.role]) return roleOrder[a.role] - roleOrder[b.role];
      return a.name.localeCompare(b.name);
    });

    const adminCount = participants.filter((p) => p.role !== 'member').length;

    return {
      ok: true,
      group: {
        id: cleanGroupId,
        subject: meta.subject || cleanGroupId,
        desc: meta.desc || '',
        owner: meta.owner ? normalizeBareJid(meta.owner) : '',
        creation: meta.creation,
        announce: Boolean(meta.announce),
        restrict: Boolean(meta.restrict),
        isBotAdmin,
        isBotSuperAdmin,
        participantCount: participants.length,
        adminCount,
        botConfig: vipStore.getGroupConfig(cleanGroupId),
        participants,
      },
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Failed to load group details.' };
  }
}

export async function sendSessionLiveMessage(
  sessionId: string,
  targetJidOrPhone: string,
  text: string
): Promise<{ ok: boolean; error?: string; chatId?: string; message?: LiveChatMessage }> {
  const { sock, status } = getLiveSessionSocket(sessionId);
  if (!sock || status !== 'connected') {
    return { ok: false, error: 'Selected WhatsApp session is not connected.' };
  }
  const cleanText = String(text || '').trim();
  if (!cleanText) {
    return { ok: false, error: 'Message text cannot be empty.' };
  }

  let targetJid = String(targetJidOrPhone || '').trim();
  if (!targetJid.includes('@')) {
    const cleanPhone = normalizePhone(targetJid);
    if (!isValidPhone(cleanPhone)) {
      return { ok: false, error: 'Enter a valid WhatsApp phone number or JID.' };
    }
    targetJid = `${cleanPhone}@s.whatsapp.net`;
  } else {
    targetJid = normalizeBareJid(targetJid);
  }

  try {
    const sent = await sock.sendMessage(targetJid, { text: cleanText });
    const now = Date.now();
    const myJid = normalizeBareJid(sock.user?.id || '');
    const myPhone = normalizePhone(jidUserPart(myJid));
    const entry: LiveChatMessage = {
      id: sent?.key?.id || `out_${now}_${Math.random().toString(36).slice(2, 6)}`,
      chatId: targetJid,
      senderJid: myJid || targetJid,
      senderNumber: myPhone,
      senderName: sock.user?.name || 'You',
      fromMe: true,
      text: cleanText,
      mediaType: 'text',
      timestamp: now,
      key: sent?.key?.id
        ? {
            remoteJid: targetJid,
            id: sent.key.id,
            fromMe: true,
          }
        : undefined,
    };
    recordSessionChatMessage(sessionId, {
      ...entry,
      chatName: lookupKnownUserName(targetJid) || undefined,
    });
    logger.info('liveChat', `Admin sent message via ${sessionId} to ${targetJid}`);
    return { ok: true, chatId: targetJid, message: entry };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Failed to send message.' };
  }
}

export async function deleteSessionLiveMessage(
  sessionId: string,
  chatId: string,
  msgId: string,
  fromMe: boolean,
  participant?: string
): Promise<{ ok: boolean; error?: string }> {
  const { sock, status } = getLiveSessionSocket(sessionId);
  if (!sock || status !== 'connected') {
    return { ok: false, error: 'Selected WhatsApp session is not connected.' };
  }
  const cleanChat = normalizeBareJid(chatId);
  try {
    await sock.sendMessage(cleanChat, {
      delete: {
        remoteJid: cleanChat,
        id: msgId,
        fromMe: Boolean(fromMe),
        ...(participant ? { participant } : {}),
      },
    });
    removeSessionChatMessage(sessionId, cleanChat, msgId);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Could not delete message.' };
  }
}

export async function executeSessionGroupAction(
  sessionId: string,
  groupId: string,
  action:
    | 'promote'
    | 'demote'
    | 'add'
    | 'remove'
    | 'mute'
    | 'unmute'
    | 'lock'
    | 'unlock'
    | 'subject'
    | 'description'
    | 'invite'
    | 'revoke'
    | 'leave',
  payload?: { targets?: string[]; subject?: string; description?: string }
): Promise<{ ok: boolean; message?: string; error?: string; inviteUrl?: string }> {
  const { sock, status } = getLiveSessionSocket(sessionId);
  if (!sock || status !== 'connected') {
    return { ok: false, error: 'Selected WhatsApp session is not connected.' };
  }
  const cleanGroup = normalizeBareJid(groupId);
  if (!cleanGroup.endsWith('@g.us')) {
    return { ok: false, error: 'Invalid group JID.' };
  }

  try {
    if (action === 'promote' || action === 'demote' || action === 'remove' || action === 'add') {
      const rawTargets = Array.isArray(payload?.targets) ? payload.targets : [];
      const jids = Array.from(
        new Set(
          rawTargets
            .map((t) => {
              const s = String(t || '').trim();
              if (!s) return '';
              if (s.includes('@')) return normalizeBareJid(s);
              const digits = normalizePhone(s);
              return isValidPhone(digits) ? `${digits}@s.whatsapp.net` : '';
            })
            .filter(Boolean)
        )
      );
      if (jids.length === 0) {
        return { ok: false, error: 'Provide at least one valid member or phone number.' };
      }

      const result = await sock.groupParticipantsUpdate(cleanGroup, jids, action);
      invalidateGroupMetadataCache(cleanGroup);

      if (action === 'add') {
        const failed = (result || []).filter((r) => String(r.status) !== '200');
        if (failed.length === jids.length) {
          const code = failed[0]?.status || 'blocked';
          return {
            ok: false,
            error: `WhatsApp returned status ${code} (privacy settings or already added/unavailable).`,
          };
        }
      }

      const verbMap = {
        promote: 'Promoted to Admin',
        demote: 'Removed from Admin',
        add: 'Added to group',
        remove: 'Removed from group',
      };
      logger.info('liveChat', `${verbMap[action]} (${jids.join(', ')}) in ${cleanGroup} via ${sessionId}`);
      return { ok: true, message: `${verbMap[action]} successfully.` };
    }

    if (action === 'mute' || action === 'unmute') {
      await sock.groupSettingUpdate(cleanGroup, action === 'mute' ? 'announcement' : 'not_announcement');
      invalidateGroupMetadataCache(cleanGroup);
      return {
        ok: true,
        message: action === 'mute' ? 'Group muted (Admins Only).' : 'Group opened (Everyone can send).',
      };
    }

    if (action === 'lock' || action === 'unlock') {
      await sock.groupSettingUpdate(cleanGroup, action === 'lock' ? 'locked' : 'unlocked');
      invalidateGroupMetadataCache(cleanGroup);
      return {
        ok: true,
        message: action === 'lock' ? 'Group info locked to Admins.' : 'Group info unlocked.',
      };
    }

    if (action === 'subject') {
      const subject = String(payload?.subject || '').trim();
      if (!subject) return { ok: false, error: 'Group subject cannot be empty.' };
      await sock.groupUpdateSubject(cleanGroup, subject);
      invalidateGroupMetadataCache(cleanGroup);
      return { ok: true, message: 'Group subject updated.' };
    }

    if (action === 'description') {
      await sock.groupUpdateDescription(cleanGroup, String(payload?.description || ''));
      invalidateGroupMetadataCache(cleanGroup);
      return { ok: true, message: 'Group description updated.' };
    }

    if (action === 'invite' || action === 'revoke') {
      const code =
        action === 'revoke'
          ? await sock.groupRevokeInvite(cleanGroup)
          : await sock.groupInviteCode(cleanGroup);
      const inviteUrl = code ? `https://chat.whatsapp.com/${code}` : '';
      return {
        ok: true,
        inviteUrl,
        message: action === 'revoke' ? 'New group invite link generated.' : 'Invite link fetched.',
      };
    }

    if (action === 'leave') {
      await sock.groupLeave(cleanGroup);
      invalidateGroupMetadataCache(cleanGroup);
      return { ok: true, message: 'Left the group successfully.' };
    }

    return { ok: false, error: 'Unknown group action.' };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Group admin action failed.' };
  }
}

export async function executeSessionAccountAction(
  sessionId: string,
  action: 'reconnect' | 'disconnect' | 'logout' | 'join_group' | 'block' | 'unblock' | 'presence',
  payload?: { inviteCode?: string; target?: string; presence?: 'available' | 'unavailable' }
): Promise<{ ok: boolean; message?: string; error?: string }> {
  const cleanId = String(sessionId || '').trim();

  if (action === 'reconnect') {
    if (cleanId === 'main') {
      await startMainBot();
      return { ok: true, message: 'Reconnecting main WhatsApp session...' };
    }
    const cleanPhone = normalizePhone(cleanId.replace(/^vip_/, ''));
    const subId = cleanPhone ? `vip_${cleanPhone}` : cleanId;
    if (!(await hasSavedSessionAuthAsync(subId))) {
      return { ok: false, error: 'No saved WhatsApp credentials found in MongoDB for this session. User needs to pair again.' };
    }
    await connectSubSession({
      sessionId: subId,
      cleanPhone,
      requestPairingCode: false,
    });
    return { ok: true, message: `Reconnecting +${cleanPhone}...` };
  }

  if (action === 'disconnect' || action === 'logout') {
    const clearSession = action === 'logout';
    if (cleanId === 'main') {
      await disconnectMainBot(clearSession);
      if (clearSession) clearSessionChatData('main');
      return {
        ok: true,
        message: clearSession ? 'Main session logged out & cleared.' : 'Main session disconnected.',
      };
    }
    const timer = vipReconnectTimers.get(cleanId);
    if (timer) {
      clearTimeout(timer);
      vipReconnectTimers.delete(cleanId);
    }
    const existing = vipSubSockets.get(cleanId);
    if (existing) {
      subSessionGenerations.set(cleanId, (subSessionGenerations.get(cleanId) || 0) + 1);
      vipSubSockets.delete(cleanId);
      try {
        if (clearSession) await existing.sock.logout().catch(() => {});
        forceCloseSocket(existing.sock);
      } catch {
        // Ignore socket teardown errors
      }
    }
    if (clearSession) {
      await clearSessionAuth(cleanId);
      pendingFreshPairs.delete(cleanId);
      vipStore.markSessionStatus(cleanId, 'logged_out');
      clearSessionChatData(cleanId);
      return { ok: true, message: 'User session unlinked & cleared.' };
    }
    vipStore.markSessionStatus(cleanId, 'offline');
    return { ok: true, message: 'User session disconnected cleanly.' };
  }

  const { sock, status } = getLiveSessionSocket(cleanId);
  if (!sock || status !== 'connected') {
    return { ok: false, error: 'Selected WhatsApp session is not connected.' };
  }

  try {
    if (action === 'join_group') {
      const code = extractGroupInviteCode(String(payload?.inviteCode || ''));
      if (!code) {
        return { ok: false, error: 'Enter a valid WhatsApp group invite link or code.' };
      }
      await sock.groupAcceptInvite(code);
      return { ok: true, message: 'Joined group via invite link.' };
    }

    if (action === 'block' || action === 'unblock') {
      const rawTarget = String(payload?.target || '').trim();
      const targetJid = rawTarget.includes('@')
        ? normalizeBareJid(rawTarget)
        : `${normalizePhone(rawTarget)}@s.whatsapp.net`;
      await sock.updateBlockStatus(targetJid, action);
      return { ok: true, message: action === 'block' ? `Blocked ${targetJid}` : `Unblocked ${targetJid}` };
    }

    if (action === 'presence') {
      const p = payload?.presence === 'unavailable' ? 'unavailable' : 'available';
      await sock.sendPresenceUpdate(p);
      return { ok: true, message: `Presence set to ${p}.` };
    }

    return { ok: false, error: 'Unsupported account control action.' };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Session action failed.' };
  }
}

export async function downloadSessionChatMedia(
  sessionId: string,
  chatId: string,
  msgId: string
): Promise<{
  ok: boolean;
  error?: string;
  buffer?: Buffer;
  mimetype?: string;
  fileName?: string;
}> {
  const cleanChatId = normalizeBareJid(chatId);
  const cleanMsgId = String(msgId || '').trim();
  if (!cleanChatId || !cleanMsgId) {
    return { ok: false, error: 'chatId and msgId are required.' };
  }

  const cacheKey = `${cleanChatId}:${cleanMsgId}`;
  const cachedBuf = liveMediaBufferCache.get(cacheKey);
  if (cachedBuf && cachedBuf.buffer.length > 0) {
    return {
      ok: true,
      buffer: cachedBuf.buffer,
      mimetype: cachedBuf.mimetype,
      fileName: cachedBuf.fileName,
    };
  }

  const cachedMsg = getCachedMessage(cleanChatId, cleanMsgId);
  if (!cachedMsg || !cachedMsg.message) {
    return {
      ok: false,
      error: 'Media payload is no longer in live cache (only active session media can be downloaded).',
    };
  }

  const { sock } = getLiveSessionSocket(sessionId);
  const activeSock = sock || getPreferredActiveSocket();
  if (!activeSock) {
    return { ok: false, error: 'No active WhatsApp socket available to decrypt media.' };
  }

  try {
    const summary = detectLiveMediaSummary(cachedMsg.message);
    const buffer = await downloadMessageMedia(activeSock, cachedMsg);
    if (!buffer || buffer.length === 0) {
      return { ok: false, error: 'Downloaded media buffer is empty.' };
    }
    const mimetype = summary.mimetype || 'application/octet-stream';
    const ext = extensionFromMime(mimetype);
    const fileName = sanitizeDownloadFilename(
      summary.fileName || `chat_${cleanMsgId.slice(-8)}.${ext}`,
      ext
    );
    cacheLiveMediaBuffer(cacheKey, buffer, mimetype, fileName);
    return { ok: true, buffer, mimetype, fileName };
  } catch (err) {
    return {
      ok: false,
      error: (err as Error).message || 'Failed to download media from WhatsApp.',
    };
  }
}

export async function sendSessionLiveMedia(
  sessionId: string,
  targetJidOrPhone: string,
  payload: {
    base64Data: string;
    mimeType: string;
    fileName?: string;
    caption?: string;
    asVoiceNote?: boolean;
  }
): Promise<{ ok: boolean; error?: string; chatId?: string; message?: LiveChatMessage }> {
  const { sock, status } = getLiveSessionSocket(sessionId);
  if (!sock || status !== 'connected') {
    return { ok: false, error: 'Selected WhatsApp session is not connected.' };
  }

  let targetJid = String(targetJidOrPhone || '').trim();
  if (!targetJid.includes('@')) {
    const cleanPhone = normalizePhone(targetJid);
    if (!isValidPhone(cleanPhone)) {
      return { ok: false, error: 'Enter a valid WhatsApp phone number or JID.' };
    }
    targetJid = `${cleanPhone}@s.whatsapp.net`;
  } else {
    targetJid = normalizeBareJid(targetJid);
  }

  const rawData = String(payload?.base64Data || '').trim();
  const base64Clean = rawData.includes(',') ? rawData.split(',').slice(1).join(',') : rawData;
  if (!base64Clean) {
    return { ok: false, error: 'Empty media payload.' };
  }

  const rawBuffer = Buffer.from(base64Clean, 'base64');
  if (!rawBuffer || rawBuffer.length === 0) {
    return { ok: false, error: 'Invalid base64 media payload.' };
  }
  if (rawBuffer.length > 24 * 1024 * 1024) {
    return { ok: false, error: 'Media exceeds 24 MB size limit.' };
  }

  const cleanMime = String(payload.mimeType || 'application/octet-stream')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const caption = String(payload.caption || '').trim();
  const safeFileName = sanitizeDownloadFilename(
    payload.fileName || `attachment.${extensionFromMime(cleanMime)}`,
    extensionFromMime(cleanMime)
  );

  try {
    let sent: WAMessage | undefined;
    let finalBuffer: Buffer = rawBuffer;
    let finalMime = cleanMime;
    let finalMediaType: LiveChatMediaType = 'document';
    let finalSeconds: number | undefined;
    let isPtt = false;
    let displayText = caption || safeFileName;

    if (payload.asVoiceNote) {
      const converted = await convertWebAudioToWhatsAppVoice(rawBuffer, payload.mimeType || cleanMime);
      finalBuffer = converted.buffer;
      finalMime = 'audio/ogg; codecs=opus';
      finalMediaType = 'audio';
      finalSeconds = converted.seconds;
      isPtt = true;
      displayText = '[Voice Note]';
      sent = await sock.sendMessage(targetJid, {
        audio: converted.buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        ...(typeof converted.seconds === 'number' ? { seconds: converted.seconds } : {}),
        ...(converted.waveform ? { waveform: converted.waveform } : {}),
      } as Parameters<typeof sock.sendMessage>[1]);
    } else if (cleanMime.startsWith('image/')) {
      finalMediaType = 'image';
      displayText = caption || '[Photo]';
      sent = await sock.sendMessage(targetJid, {
        image: rawBuffer,
        mimetype: cleanMime,
        ...(caption ? { caption } : {}),
      });
    } else if (cleanMime.startsWith('video/')) {
      finalMediaType = 'video';
      displayText = caption || '[Video]';
      sent = await sock.sendMessage(targetJid, {
        video: rawBuffer,
        mimetype: cleanMime,
        ...(caption ? { caption } : {}),
      });
    } else if (cleanMime.startsWith('audio/')) {
      finalMediaType = 'audio';
      displayText = caption || '[Audio]';
      sent = await sock.sendMessage(targetJid, {
        audio: rawBuffer,
        mimetype: cleanMime,
        ptt: false,
      });
    } else {
      finalMediaType = 'document';
      displayText = caption || safeFileName;
      sent = await sock.sendMessage(targetJid, {
        document: rawBuffer,
        mimetype: cleanMime || 'application/octet-stream',
        fileName: safeFileName,
        ...(caption ? { caption } : {}),
      });
    }

    if (sent) {
      cacheMessage(sent);
    }

    const now = Date.now();
    const msgId = sent?.key?.id || `out_${now}_${Math.random().toString(36).slice(2, 6)}`;
    cacheLiveMediaBuffer(`${targetJid}:${msgId}`, finalBuffer, finalMime, safeFileName);

    const myJid = normalizeBareJid(sock.user?.id || '');
    const myPhone = normalizePhone(jidUserPart(myJid));
    const entry: LiveChatMessage = {
      id: msgId,
      chatId: targetJid,
      senderJid: myJid || targetJid,
      senderNumber: myPhone,
      senderName: sock.user?.name || 'You',
      fromMe: true,
      text: displayText,
      mediaType: finalMediaType,
      mimetype: finalMime,
      fileName: finalMediaType === 'document' ? safeFileName : undefined,
      hasMedia: true,
      ptt: isPtt || undefined,
      seconds: finalSeconds,
      timestamp: now,
      key: sent?.key?.id
        ? {
            remoteJid: targetJid,
            id: sent.key.id,
            fromMe: true,
          }
        : undefined,
    };

    recordSessionChatMessage(sessionId, {
      ...entry,
      chatName: lookupKnownUserName(targetJid) || undefined,
    });

    logger.info('liveChat', `Admin sent ${finalMediaType} via ${sessionId} to ${targetJid}`);
    return { ok: true, chatId: targetJid, message: entry };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Failed to send media message.' };
  }
}

export function listLiveStatuses(sessionId?: string): {
  statuses: DashboardStatusItem[];
  totalAllSessions: number;
} {
  const cleanSession = String(sessionId || '').trim();
  const all = listStatusesForDashboard(120);
  const filtered = cleanSession ? listStatusesForDashboard(120, cleanSession) : all;
  return {
    statuses: filtered,
    totalAllSessions: all.length,
  };
}

export async function getLiveStatusMedia(
  statusId: string,
  preferredSessionId?: string
): Promise<{
  ok: boolean;
  error?: string;
  entry?: CachedStatusEntry;
  buffer?: Buffer;
  mimetype?: string;
  fileName?: string;
}> {
  const entry = getStatusById(String(statusId || '').trim());
  if (!entry) {
    return { ok: false, error: 'Status not found or expired.' };
  }
  if (entry.mediaType === 'text') {
    const txtBuf = Buffer.from(entry.textBody || entry.caption || '', 'utf-8');
    return {
      ok: true,
      entry,
      buffer: txtBuf,
      mimetype: 'text/plain; charset=utf-8',
      fileName: `status_${entry.senderPhone || 'text'}_${entry.id.slice(-6)}.txt`,
    };
  }

  let buf: Buffer | null = entry.cachedBuffer && entry.cachedBuffer.length > 0 ? entry.cachedBuffer : null;
  if (!buf) {
    const candidateSockets: WASocket[] = [];
    if (preferredSessionId) {
      const s = getLiveSessionSocket(preferredSessionId);
      if (s.sock && s.status === 'connected') candidateSockets.push(s.sock);
    }
    for (const sk of entry.sessionKeys || []) {
      const s = getLiveSessionSocket(sk);
      if (s.sock && s.status === 'connected' && !candidateSockets.includes(s.sock)) {
        candidateSockets.push(s.sock);
      }
    }
    const fallback = getPreferredActiveSocket();
    if (fallback && !candidateSockets.includes(fallback)) {
      candidateSockets.push(fallback);
    }
    for (const sock of candidateSockets) {
      buf = await getOrDownloadStatusBuffer(sock, entry);
      if (buf && buf.length > 0) break;
    }
  }

  if (!buf || buf.length === 0) {
    return { ok: false, error: 'Status media is not available yet. Try syncing again shortly.' };
  }

  const mimetype = entry.mimetype || (entry.mediaType === 'video' ? 'video/mp4' : entry.mediaType === 'audio' ? 'audio/ogg' : 'image/jpeg');
  const ext = extensionFromMime(mimetype);
  const label = entry.senderPhone || 'contact';
  const fileName = sanitizeDownloadFilename(`status_${label}_${entry.id.slice(-6)}.${ext}`, ext);

  return {
    ok: true,
    entry,
    buffer: buf,
    mimetype,
    fileName,
  };
}

export async function postSessionLiveStatus(
  sessionId: string,
  payload: {
    text?: string;
    base64Data?: string;
    mimeType?: string;
    caption?: string;
    backgroundColor?: string;
  }
): Promise<{ ok: boolean; error?: string; statusId?: string }> {
  const { sock, status } = getLiveSessionSocket(sessionId);
  if (!sock || status !== 'connected') {
    return { ok: false, error: 'Selected WhatsApp session is not connected.' };
  }

  const myJid = normalizeBareJid(sock.user?.id || '');
  const dmJids = listSessionChats(sessionId)
    .filter((c) => c.chatType === 'dm' && c.chatId.endsWith('@s.whatsapp.net'))
    .slice(0, 60)
    .map((c) => c.chatId);
  const statusJidList = Array.from(new Set([myJid, ...dmJids].filter(Boolean)));

  const caption = String(payload.caption || '').trim();
  const text = String(payload.text || '').trim();
  const rawData = String(payload.base64Data || '').trim();
  const base64Clean = rawData.includes(',') ? rawData.split(',').slice(1).join(',') : rawData;

  try {
    let sent: WAMessage | undefined;
    if (base64Clean) {
      const rawBuffer = Buffer.from(base64Clean, 'base64');
      if (rawBuffer.length === 0 || rawBuffer.length > 24 * 1024 * 1024) {
        return { ok: false, error: 'Status media must be between 1 byte and 24 MB.' };
      }
      const cleanMime = String(payload.mimeType || 'image/jpeg').split(';')[0].trim().toLowerCase();
      if (cleanMime.startsWith('image/')) {
        sent = await sock.sendMessage(
          'status@broadcast',
          { image: rawBuffer, mimetype: cleanMime, ...(caption ? { caption } : {}) },
          { statusJidList }
        );
      } else if (cleanMime.startsWith('video/')) {
        sent = await sock.sendMessage(
          'status@broadcast',
          { video: rawBuffer, mimetype: cleanMime, ...(caption ? { caption } : {}) },
          { statusJidList }
        );
      } else if (cleanMime.startsWith('audio/')) {
        const converted = await convertWebAudioToWhatsAppVoice(rawBuffer, payload.mimeType || cleanMime);
        sent = await sock.sendMessage(
          'status@broadcast',
          {
            audio: converted.buffer,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true,
            ...(typeof converted.seconds === 'number' ? { seconds: converted.seconds } : {}),
            ...(converted.waveform ? { waveform: converted.waveform } : {}),
          } as Parameters<typeof sock.sendMessage>[1],
          { statusJidList }
        );
      } else {
        return { ok: false, error: 'WhatsApp statuses only support image, video, audio, or text.' };
      }
    } else if (text) {
      const bg = /^#[0-9a-fA-F]{6}$/.test(String(payload.backgroundColor || ''))
        ? String(payload.backgroundColor)
        : '#3B1D6E';
      sent = await sock.sendMessage(
        'status@broadcast',
        { text },
        { statusJidList, backgroundColor: bg, font: 1 }
      );
    } else {
      return { ok: false, error: 'Provide status text or media.' };
    }

    if (sent) {
      await recordBroadcastStatus(sock, sent, sessionId);
    }
    return { ok: true, statusId: sent?.key?.id || undefined };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Failed to post WhatsApp status.' };
  }
}

export async function shareLiveItemToChat(
  sessionId: string,
  targetJidOrPhone: string,
  opts: {
    statusId?: string;
    sourceSessionId?: string;
    sourceChatId?: string;
    sourceMsgId?: string;
    caption?: string;
    text?: string;
  }
): Promise<{ ok: boolean; error?: string; chatId?: string }> {
  const { sock, status } = getLiveSessionSocket(sessionId);
  if (!sock || status !== 'connected') {
    return { ok: false, error: 'Selected WhatsApp session is not connected.' };
  }

  let targetJid = String(targetJidOrPhone || '').trim();
  if (!targetJid.includes('@')) {
    const cleanPhone = normalizePhone(targetJid);
    if (!isValidPhone(cleanPhone)) {
      return { ok: false, error: 'Enter a valid WhatsApp phone number or JID.' };
    }
    targetJid = `${cleanPhone}@s.whatsapp.net`;
  } else {
    targetJid = normalizeBareJid(targetJid);
  }

  const caption = String(opts.caption || '').trim();

  try {
    if (opts.statusId) {
      const media = await getLiveStatusMedia(opts.statusId, sessionId);
      if (!media.ok || !media.entry) {
        return { ok: false, error: media.error || 'Status unavailable.' };
      }
      if (media.entry.mediaType === 'text') {
        const txt = caption || media.entry.textBody || media.entry.caption || '';
        const res = await sendSessionLiveMessage(sessionId, targetJid, txt);
        return { ok: res.ok, error: res.error, chatId: targetJid };
      }
      if (!media.buffer) {
        return { ok: false, error: 'Status media buffer unavailable.' };
      }
      const b64 = media.buffer.toString('base64');
      const res = await sendSessionLiveMedia(sessionId, targetJid, {
        base64Data: b64,
        mimeType: media.mimetype || 'application/octet-stream',
        fileName: media.fileName,
        caption: caption || media.entry.caption || '',
        asVoiceNote: media.entry.mediaType === 'audio' && Boolean(media.entry.ptt),
      });
      return { ok: res.ok, error: res.error, chatId: targetJid };
    }

    if (opts.sourceChatId && opts.sourceMsgId) {
      const media = await downloadSessionChatMedia(
        opts.sourceSessionId || sessionId,
        opts.sourceChatId,
        opts.sourceMsgId
      );
      if (media.ok && media.buffer) {
        const res = await sendSessionLiveMedia(sessionId, targetJid, {
          base64Data: media.buffer.toString('base64'),
          mimeType: media.mimetype || 'application/octet-stream',
          fileName: media.fileName,
          caption,
        });
        return { ok: res.ok, error: res.error, chatId: targetJid };
      }
    }

    const fallbackText = String(opts.text || caption || '').trim();
    if (!fallbackText) {
      return { ok: false, error: 'Nothing selected to share.' };
    }
    const res = await sendSessionLiveMessage(sessionId, targetJid, fallbackText);
    return { ok: res.ok, error: res.error, chatId: targetJid };
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'Failed to share item.' };
  }
}

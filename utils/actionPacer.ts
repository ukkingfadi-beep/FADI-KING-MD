import type { WASocket } from '@whiskeysockets/baileys';
import { loadConfig } from '../config/bot.config.ts';
import { getRandomDelayMs } from './rateLimiter.ts';

export const MANDATORY_PACE_MIN_MS = 3000;
export const MANDATORY_PACE_MAX_MS = 5000;
const MAX_PASSIVE_QUEUE_DEPTH = 4;

interface SocketPacerState {
  tail: Promise<void>;
  lastActionAt: number;
  passivePending: number;
}

const socketPacers = new WeakMap<object, SocketPacerState>();
const receiptPacers = new WeakMap<object, SocketPacerState>();

function getPacerState(map: WeakMap<object, SocketPacerState>, sock: object): SocketPacerState {
  let state = map.get(sock);
  if (!state) {
    state = {
      tail: Promise.resolve(),
      lastActionAt: 0,
      passivePending: 0,
    };
    map.set(sock, state);
  }
  return state;
}

export function getMandatoryPaceWindowMs(): { minMs: number; maxMs: number } {
  try {
    const cfg = loadConfig();
    const cfgMin = Number(cfg.humanDelayMinMs);
    const cfgMax = Number(cfg.humanDelayMaxMs);
    const minMs = Math.max(
      MANDATORY_PACE_MIN_MS,
      Math.min(MANDATORY_PACE_MAX_MS, Number.isFinite(cfgMin) && cfgMin > 0 ? cfgMin : MANDATORY_PACE_MIN_MS)
    );
    const maxMs = Math.max(
      minMs,
      Math.min(MANDATORY_PACE_MAX_MS, Number.isFinite(cfgMax) && cfgMax > 0 ? cfgMax : MANDATORY_PACE_MAX_MS)
    );
    return { minMs, maxMs };
  } catch {
    return { minMs: MANDATORY_PACE_MIN_MS, maxMs: MANDATORY_PACE_MAX_MS };
  }
}

export function getMandatoryPaceDelayMs(minOverride?: number, maxOverride?: number): number {
  const window = getMandatoryPaceWindowMs();
  const minMs = Math.max(MANDATORY_PACE_MIN_MS, Math.min(MANDATORY_PACE_MAX_MS, minOverride ?? window.minMs));
  const maxMs = Math.max(minMs, Math.min(MANDATORY_PACE_MAX_MS, maxOverride ?? window.maxMs));
  return getRandomDelayMs(minMs, maxMs);
}

export function getLastSocketActionAt(sock: WASocket | null | undefined): number {
  if (!sock) return 0;
  return socketPacers.get(sock)?.lastActionAt || 0;
}

export interface PacedActionOptions {
  /** Chat JID where typing/recording presence should be shown while spacing out the action. */
  presenceJid?: string;
  presenceMode?: 'composing' | 'recording';
  showPresence?: boolean;
  /** Minimum delay override (clamped to mandatory >= 3000ms). */
  minGapMs?: number;
  /** Maximum delay override (clamped to mandatory <= 5000ms). */
  maxGapMs?: number;
  /** Passive actions (e.g. auto-react) are dropped if the queue already has >= 4 passive items waiting. */
  passive?: boolean;
  /** Force waiting the 3-5s delay even when no prior action has happened on this socket yet. */
  waitIfIdle?: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runOnPacerQueue<T>(
  map: WeakMap<object, SocketPacerState>,
  sock: WASocket,
  options: PacedActionOptions,
  fn: () => Promise<T>
): Promise<T | undefined> {
  const state = getPacerState(map, sock);
  if (options.passive && state.passivePending >= MAX_PASSIVE_QUEUE_DEPTH) {
    return undefined;
  }
  if (options.passive) {
    state.passivePending += 1;
  }

  const run = async (): Promise<T | undefined> => {
    try {
      const targetGapMs = getMandatoryPaceDelayMs(options.minGapMs, options.maxGapMs);
      const now = Date.now();
      const elapsedSinceLast = state.lastActionAt > 0 ? now - state.lastActionAt : Infinity;
      const waitMs =
        state.lastActionAt > 0
          ? Math.max(0, targetGapMs - elapsedSinceLast)
          : options.waitIfIdle
            ? targetGapMs
            : 0;

      const presenceJid = options.presenceJid;
      const shouldPresence = Boolean(
        options.showPresence !== false &&
          presenceJid &&
          presenceJid !== 'status@broadcast' &&
          waitMs >= 650 &&
          typeof sock.sendPresenceUpdate === 'function'
      );

      if (waitMs > 0) {
        let presenceTimer: NodeJS.Timeout | undefined;
        if (shouldPresence && presenceJid) {
          const leadIn = Math.min(550, Math.floor(waitMs * 0.25));
          presenceTimer = setTimeout(() => {
            void sock.sendPresenceUpdate(options.presenceMode || 'composing', presenceJid).catch(() => {});
          }, leadIn);
          presenceTimer.unref?.();
        }
        await sleep(waitMs);
        if (presenceTimer) clearTimeout(presenceTimer);
      }

      try {
        return await fn();
      } finally {
        state.lastActionAt = Date.now();
        if (shouldPresence && presenceJid && typeof sock.sendPresenceUpdate === 'function') {
          void sock.sendPresenceUpdate('paused', presenceJid).catch(() => {});
        }
      }
    } finally {
      if (options.passive && state.passivePending > 0) {
        state.passivePending -= 1;
      }
    }
  };

  const resultPromise = state.tail.then(run, run);
  state.tail = resultPromise.then(
    () => undefined,
    () => undefined
  );
  return resultPromise;
}

export async function runPacedSocketAction<T>(
  sock: WASocket,
  options: PacedActionOptions,
  fn: () => Promise<T>
): Promise<T> {
  return (await runOnPacerQueue(socketPacers, sock, options, fn)) as T;
}

export async function runPacedReceiptAction<T>(
  sock: WASocket,
  fn: () => Promise<T>
): Promise<T | undefined> {
  return runOnPacerQueue(
    receiptPacers,
    sock,
    { showPresence: false, passive: true },
    fn
  );
}

function inferMessageSendTimeoutMs(content: Parameters<WASocket['sendMessage']>[1]): number {
  const isObj = Boolean(content && typeof content === 'object');
  const obj = (isObj ? content : {}) as Record<string, unknown>;
  const isLargeMedia = 'video' in obj || 'document' in obj || 'audio' in obj;
  return isLargeMedia ? 45_000 : 22_000;
}

function withMediaUploadTimeout(
  content: Parameters<WASocket['sendMessage']>[1],
  options?: Parameters<WASocket['sendMessage']>[2]
): Parameters<WASocket['sendMessage']>[2] {
  const isObj = Boolean(content && typeof content === 'object');
  const obj = (isObj ? content : {}) as Record<string, unknown>;
  const isLargeMedia = 'video' in obj || 'document' in obj || 'audio' in obj;
  const isAnyMedia = isLargeMedia || 'image' in obj || 'sticker' in obj;
  if (isAnyMedia && (!options || options.mediaUploadTimeoutMs === undefined)) {
    return { ...(options || {}), mediaUploadTimeoutMs: isLargeMedia ? 30_000 : 10_000 };
  }
  return options;
}

export async function pacedSendMessage(
  sock: WASocket,
  targetJid: string,
  content: Parameters<WASocket['sendMessage']>[1],
  options?: Parameters<WASocket['sendMessage']>[2],
  paceOpts?: Omit<PacedActionOptions, 'presenceJid'>
) {
  const obj = (content && typeof content === 'object' ? content : {}) as Record<string, unknown>;
  const isMetaAction = 'react' in obj || 'delete' in obj || 'pin' in obj;
  const isAudioNote = 'audio' in obj;
  const timeoutMs = inferMessageSendTimeoutMs(content);
  const mergedOptions = withMediaUploadTimeout(content, options);

  return runOnPacerQueue(
    socketPacers,
    sock,
    {
      presenceJid: targetJid,
      presenceMode: isAudioNote ? 'recording' : 'composing',
      showPresence: !isMetaAction,
      ...paceOpts,
    },
    async () => {
      let timer: NodeJS.Timeout | undefined;
      return Promise.race([
        sock.sendMessage(targetJid, content, mergedOptions),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`WhatsApp sendMessage timed out after ${timeoutMs}ms`)),
            timeoutMs
          );
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }
  );
}

export async function pacedRelayMessage(
  sock: WASocket,
  targetJid: string,
  message: Parameters<WASocket['relayMessage']>[1],
  options: Parameters<WASocket['relayMessage']>[2],
  paceOpts?: Omit<PacedActionOptions, 'presenceJid'>
) {
  return runOnPacerQueue(
    socketPacers,
    sock,
    {
      presenceJid: targetJid,
      showPresence: false,
      ...paceOpts,
    },
    async () => {
      let relayTimer: NodeJS.Timeout | undefined;
      return Promise.race([
        sock.relayMessage(targetJid, message, options),
        new Promise<never>((_resolve, reject) => {
          relayTimer = setTimeout(
            () => reject(new Error('WhatsApp relayMessage timed out after 25000ms')),
            25_000
          );
        }),
      ]).finally(() => {
        if (relayTimer) clearTimeout(relayTimer);
      });
    }
  );
}

export async function pacedGroupParticipantsUpdate(
  sock: WASocket,
  groupId: string,
  participants: string[],
  action: Parameters<WASocket['groupParticipantsUpdate']>[2],
  paceOpts?: Omit<PacedActionOptions, 'presenceJid'>
) {
  return runOnPacerQueue(
    socketPacers,
    sock,
    {
      showPresence: false,
      ...paceOpts,
    },
    () => sock.groupParticipantsUpdate(groupId, participants, action)
  );
}

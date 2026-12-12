import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { Resvg } from '@resvg/resvg-js';
import ffmpegStatic from 'ffmpeg-static';
import {
  downloadContentFromMessage,
  downloadMediaMessage,
  generateWAMessageFromContent,
  getContentType,
  jidNormalizedUser,
  proto,
  type CacheStore,
  type MediaType,
  type WAMessage,
  type WAMessageKey,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino from 'pino';

import { resolveDataDir } from './db.ts';
import {
  extractContextInfo,
  extractFirstUrl,
  hasValidMediaPayload,
  normalizeBareJid,
  unwrapMessage,
} from './jidHelper.ts';
import {
  isGeminiConfigured,
  synthesizeAlternateMaleTts,
  synthesizePakistaniFemaleTts,
} from './geminiService.ts';
import { logger } from './logger.ts';

const execFileAsync = promisify(execFile);
const silentLogger = pino({ level: 'silent' });

function resolveFfmpegBin(): string {
  if (typeof ffmpegStatic === 'string' && ffmpegStatic && fs.existsSync(ffmpegStatic)) {
    return ffmpegStatic;
  }
  return 'ffmpeg';
}

export async function isFfmpegAvailable(): Promise<boolean> {
  try {
    await execFileAsync(resolveFfmpegBin(), ['-version'], { timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

export function extractQuotedMessage(msg: WAMessage): proto.IMessage | null {
  const ctx = extractContextInfo(msg.message);
  if (!ctx?.quotedMessage) return null;
  return unwrapMessage(ctx.quotedMessage) || ctx.quotedMessage;
}

export function isViewOnceMediaMessage(message: proto.IMessage | null | undefined): boolean {
  let current: proto.IMessage | undefined = message || undefined;
  for (let depth = 0; depth < 8 && current; depth += 1) {
    if (
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message
    ) {
      return true;
    }
    if (
      current.imageMessage?.viewOnce ||
      current.videoMessage?.viewOnce ||
      current.audioMessage?.viewOnce ||
      current.ptvMessage?.viewOnce
    ) {
      return true;
    }
    const next: proto.IMessage | null | undefined =
      current.ephemeralMessage?.message ||
      current.documentWithCaptionMessage?.message ||
      current.deviceSentMessage?.message ||
      current.botInvokeMessage?.message ||
      current.groupStatusMessage?.message ||
      current.groupStatusMessageV2?.message ||
      current.associatedChildMessage?.message;
    if (!next) break;
    current = next;
  }
  return false;
}

export function unwrapViewOnce(message: proto.IMessage | null | undefined): proto.IMessage | null {
  if (!message) return null;
  let current: proto.IMessage | undefined = message;
  for (let depth = 0; depth < 8 && current; depth += 1) {
    const next: proto.IMessage | null | undefined =
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message ||
      current.ephemeralMessage?.message ||
      current.documentWithCaptionMessage?.message ||
      current.deviceSentMessage?.message ||
      current.botInvokeMessage?.message ||
      current.groupStatusMessage?.message ||
      current.groupStatusMessageV2?.message ||
      current.groupStatusMentionMessage?.message ||
      current.statusMentionMessage?.message ||
      current.associatedChildMessage?.message;
    if (!next) break;
    current = next;
  }
  const unwrapped = unwrapMessage(current) || current;
  if (
    unwrapped?.imageMessage ||
    unwrapped?.videoMessage ||
    unwrapped?.ptvMessage ||
    unwrapped?.audioMessage
  ) {
    return unwrapped;
  }
  return null;
}

export function extractBinaryBuffer(val: unknown): Buffer | undefined {
  const bytes = toBinaryBuffer(val);
  return bytes && bytes.length > 0 ? Buffer.from(bytes) : undefined;
}

function toBinaryBuffer(val: unknown): Uint8Array | undefined {
  if (!val) return undefined;
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) return val;
  if (typeof val === 'string') {
    try {
      return Buffer.from(val, 'base64');
    } catch {
      return undefined;
    }
  }
  if (typeof val === 'object') {
    const obj = val as { data?: number[] } & Record<string, unknown>;
    if (Array.isArray(obj.data)) {
      return Uint8Array.from(obj.data);
    }
    if ('0' in obj) {
      const nums: number[] = [];
      for (let i = 0; String(i) in obj; i += 1) {
        nums.push(Number(obj[String(i)] || 0));
      }
      if (nums.length > 0) return Uint8Array.from(nums);
    }
  }
  return undefined;
}

function ensureDownloadableUrl(message: proto.IMessage): proto.IMessage {
  const clone: proto.IMessage = { ...message };
  for (const key of ['imageMessage', 'videoMessage', 'ptvMessage', 'audioMessage', 'stickerMessage', 'documentMessage'] as const) {
    const media = clone[key];
    if (!media) continue;
    const cleanUrl = typeof media.url === 'string' ? media.url.trim() : '';
    const rawDirect =
      typeof media.directPath === 'string' && media.directPath.trim()
        ? media.directPath.trim()
        : 'thumbnailDirectPath' in media &&
            typeof (media as { thumbnailDirectPath?: unknown }).thumbnailDirectPath === 'string'
          ? (media as { thumbnailDirectPath: string }).thumbnailDirectPath.trim()
          : '';
    const resolvedUrl =
      cleanUrl || (rawDirect ? `https://mmg.whatsapp.net${rawDirect.startsWith('/') ? '' : '/'}${rawDirect}` : '');
    const normalizedKey = toBinaryBuffer(media.mediaKey);
    const normalizedEncSha = toBinaryBuffer(media.fileEncSha256);
    const normalizedSha = toBinaryBuffer(media.fileSha256);

    clone[key] = {
      ...media,
      ...(resolvedUrl ? { url: resolvedUrl } : {}),
      ...(normalizedKey ? { mediaKey: normalizedKey } : {}),
      ...(normalizedEncSha ? { fileEncSha256: normalizedEncSha } : {}),
      ...(normalizedSha ? { fileSha256: normalizedSha } : {}),
    } as typeof media;
  }
  return clone;
}

export async function downloadMessageMedia(
  sock: WASocket,
  targetMessage: WAMessage
): Promise<Buffer> {
  const unwrapped = targetMessage.message ? unwrapMessage(targetMessage.message) || targetMessage.message : undefined;
  const normalizedInner = unwrapped ? ensureDownloadableUrl(unwrapped) : undefined;
  const normalizedMessage: WAMessage = normalizedInner
    ? { ...targetMessage, message: normalizedInner }
    : targetMessage;

  try {
    const result = await downloadMediaMessage(
      normalizedMessage,
      'buffer',
      {},
      {
        logger: silentLogger as unknown as Parameters<typeof sock.updateMediaMessage>[0] extends never ? never : any,
        reuploadRequest: sock.updateMediaMessage,
      }
    );
    const buf = Buffer.isBuffer(result) ? result : Buffer.from(result);
    if (buf.length > 0) return buf;
  } catch (primaryErr) {
    // Fall back to direct HKDF stream decryption via downloadContentFromMessage
    if (normalizedInner) {
      const mapping: Array<[keyof proto.IMessage, MediaType]> = [
        ['imageMessage', 'image'],
        ['videoMessage', 'video'],
        ['ptvMessage', 'ptv'],
        ['audioMessage', 'audio'],
        ['stickerMessage', 'sticker'],
        ['documentMessage', 'document'],
      ];
      for (const [field, mediaType] of mapping) {
        const node = normalizedInner[field] as
          | { mediaKey?: Uint8Array | null; directPath?: string | null; url?: string | null }
          | undefined;
        if (node && node.mediaKey && (node.directPath || node.url)) {
          try {
            const stream = await downloadContentFromMessage(node, mediaType);
            const chunks: Buffer[] = [];
            for await (const chunk of stream) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            }
            const directBuf = Buffer.concat(chunks);
            if (directBuf.length > 0) return directBuf;
          } catch {
            // Throw original error below if direct fallback also fails
          }
        }
      }
    }
    throw primaryErr;
  }

  throw new Error('Downloaded media buffer was empty.');
}

export interface CachedViewOnceEntry {
  type: 'image' | 'video' | 'audio';
  buffer: Buffer;
  mimetype?: string;
  caption?: string;
  ptt?: boolean;
  seconds?: number;
}

const MAX_VIEW_ONCE_CACHE_ITEMS = 45;
const MAX_VIEW_ONCE_CACHE_BYTES = 25 * 1024 * 1024;
const viewOnceMediaCache = new Map<string, CachedViewOnceEntry>();
const viewOnceInflight = new Map<string, Promise<void>>();

export interface UnavailableViewOnceEntry {
  cleanKey: WAMessageKey;
  altKeys: WAMessageKey[];
  recordedAt: number;
  unavailableType?: string;
  timestampSec?: number;
  pdoStatus?: 'pending' | 'received' | 'rejected';
  pdoRejectionReason?: string;
  lastPdoSentAt?: number;
  pendingPdoStanzas?: Set<string>;
}

const unavailableViewOnceKeys = new Map<string, UnavailableViewOnceEntry>();
const pdoStanzaToMsgIds = new Map<string, string[]>();
const socketPlaceholderCaches = new WeakMap<WASocket, CacheStore>();

export function registerSocketPlaceholderCache(sock: WASocket, cache: CacheStore): void {
  socketPlaceholderCaches.set(sock, cache);
}

export function hasUnavailableViewOnceKey(msgId: string | undefined | null): boolean {
  if (!msgId) return false;
  return unavailableViewOnceKeys.has(msgId);
}

export async function clearSocketPlaceholderCacheEntry(sock: WASocket, msgId: string): Promise<void> {
  const cache = socketPlaceholderCaches.get(sock);
  if (!cache || !msgId) return;
  try {
    await cache.del(msgId);
  } catch {
    // Ignore cache delete errors
  }
}

export async function seedSocketPlaceholderCacheEntry(
  sock: WASocket,
  msgId: string,
  msgData: Record<string, unknown>
): Promise<void> {
  const cache = socketPlaceholderCaches.get(sock);
  if (!cache || !msgId) return;
  try {
    await cache.set(msgId, msgData);
  } catch {
    // Ignore cache seed errors
  }
}

export function sanitizeMessageKeyForPdo(key: WAMessage['key'] | null | undefined): WAMessageKey | undefined {
  if (!key?.id || !key?.remoteJid) return undefined;
  const cleanRemote = normalizeBareJid(key.remoteJid);
  if (!cleanRemote) return undefined;
  const cleanParticipant = key.participant ? normalizeBareJid(key.participant) : '';
  return {
    remoteJid: cleanRemote,
    fromMe: Boolean(key.fromMe),
    id: key.id,
    ...(cleanParticipant ? { participant: cleanParticipant } : {}),
  };
}

export function recordUnavailableViewOnceKey(
  key: WAMessage['key'] | null | undefined,
  meta?: { unavailableType?: string; timestampSec?: number }
): void {
  const id = key?.id;
  const cleanKey = sanitizeMessageKeyForPdo(key);
  if (!id || !cleanKey) return;

  const altKeys: WAMessageKey[] = [];
  const seenSig = new Set<string>([
    `${cleanKey.remoteJid}|${Boolean(cleanKey.fromMe)}|${cleanKey.participant || ''}`,
  ]);
  const pushAlt = (candidate: WAMessageKey) => {
    const cleanCand = sanitizeMessageKeyForPdo(candidate);
    if (!cleanCand?.remoteJid || !cleanCand?.id) return;
    const sig = `${cleanCand.remoteJid}|${Boolean(cleanCand.fromMe)}|${cleanCand.participant || ''}`;
    if (seenSig.has(sig)) return;
    seenSig.add(sig);
    altKeys.push(cleanCand);
  };

  const cleanPartAlt = key?.participantAlt ? normalizeBareJid(key.participantAlt) : '';
  const cleanPart = cleanKey.participant || '';
  const cleanRemoteAlt = key?.remoteJidAlt ? normalizeBareJid(key.remoteJidAlt) : '';

  if (cleanPartAlt && cleanPartAlt !== cleanPart) {
    pushAlt({
      remoteJid: cleanKey.remoteJid,
      fromMe: Boolean(key.fromMe),
      id,
      participant: cleanPartAlt,
    });
  }
  if (cleanRemoteAlt && cleanRemoteAlt !== cleanKey.remoteJid) {
    pushAlt({
      remoteJid: cleanRemoteAlt,
      fromMe: Boolean(key.fromMe),
      id,
      ...(cleanPartAlt
        ? { participant: cleanPartAlt }
        : cleanPart
          ? { participant: cleanPart }
          : {}),
    });
  }

  const existing = unavailableViewOnceKeys.get(id);
  if (existing) {
    for (const oldAlt of existing.altKeys) {
      pushAlt(oldAlt);
    }
  }

  const nextUnavailableType =
    meta?.unavailableType && meta.unavailableType !== 'unknown'
      ? meta.unavailableType
      : existing?.unavailableType;
  const nextTimestampSec =
    meta?.timestampSec && meta.timestampSec > 0
      ? meta.timestampSec
      : existing?.timestampSec;

  unavailableViewOnceKeys.set(id, {
    cleanKey: existing?.cleanKey || cleanKey,
    altKeys,
    recordedAt: existing?.recordedAt || Date.now(),
    unavailableType: nextUnavailableType,
    timestampSec: nextTimestampSec,
    pdoStatus: existing?.pdoStatus,
    pdoRejectionReason: existing?.pdoRejectionReason,
    lastPdoSentAt: existing?.lastPdoSentAt,
    pendingPdoStanzas: existing?.pendingPdoStanzas || new Set<string>(),
  });
  if (unavailableViewOnceKeys.size > 300) {
    const oldest = unavailableViewOnceKeys.keys().next().value;
    if (oldest) unavailableViewOnceKeys.delete(oldest);
  }
}

export function getUnavailableViewOnceKey(msgId: string): WAMessage['key'] | undefined {
  if (!msgId) return undefined;
  return unavailableViewOnceKeys.get(msgId)?.cleanKey;
}

export function getUnavailableViewOnceRecord(msgId: string): UnavailableViewOnceEntry | undefined {
  if (!msgId) return undefined;
  return unavailableViewOnceKeys.get(msgId);
}

export function markViewOncePdoOutcome(
  msgId: string,
  status: 'pending' | 'received' | 'rejected',
  reason?: string
): void {
  if (!msgId) return;
  const existing = unavailableViewOnceKeys.get(msgId);
  if (!existing) return;
  existing.pdoStatus = status;
  if (status === 'received') {
    existing.pendingPdoStanzas?.clear();
  }
  if (reason) existing.pdoRejectionReason = reason;
}

export function extractPeerDataResponseMessages(
  protocolMsg: proto.Message.IProtocolMessage | null | undefined
): { decodedMessages: WAMessage[]; rejectedMsgIds: string[] } {
  const decodedMessages: WAMessage[] = [];
  const rejectedMsgIds: string[] = [];
  const response = protocolMsg?.peerDataOperationRequestResponseMessage;
  if (!response) return { decodedMessages, rejectedMsgIds };

  const stanzaId = response.stanzaId || '';
  const trackedIds = stanzaId ? pdoStanzaToMsgIds.get(stanzaId) || [] : [];
  const results = response.peerDataOperationResult || [];
  let decodedCount = 0;

  for (const result of results) {
    const rawBytes = result?.placeholderMessageResendResponse?.webMessageInfoBytes;
    if (rawBytes && rawBytes.length > 0) {
      try {
        const decoded = proto.WebMessageInfo.decode(rawBytes) as WAMessage;
        const msgId = decoded.key?.id || trackedIds[0];
        if (msgId) {
          const fallbackRecord = unavailableViewOnceKeys.get(msgId);
          if (!decoded.key?.remoteJid && fallbackRecord?.cleanKey) {
            decoded.key = {
              ...fallbackRecord.cleanKey,
              ...decoded.key,
              remoteJid: fallbackRecord.cleanKey.remoteJid,
              id: msgId,
            };
          }
          markViewOncePdoOutcome(msgId, 'received');
        }
        if (decoded.key?.id && decoded.key?.remoteJid) {
          decodedMessages.push(decoded);
        }
        decodedCount += 1;
      } catch {
        // Ignore malformed WebMessageInfo bytes
      }
    }
  }

  for (const trackedId of trackedIds) {
    const existing = unavailableViewOnceKeys.get(trackedId);
    if (stanzaId && existing?.pendingPdoStanzas) {
      existing.pendingPdoStanzas.delete(stanzaId);
    }
    if (decodedCount === 0 && existing && existing.pdoStatus !== 'received') {
      const stillPending = Boolean(existing.pendingPdoStanzas && existing.pendingPdoStanzas.size > 0);
      const fetchResult = results.find((r) => r?.mediaUploadResult || r?.linkPreviewResponse)?.mediaUploadResult;
      const reason = fetchResult ? `result:${String(fetchResult)}` : 'empty_pdo_response';
      if (!stillPending) {
        existing.pdoStatus = 'rejected';
        existing.pdoRejectionReason = reason;
        rejectedMsgIds.push(trackedId);
      }
    }
  }

  if (stanzaId) {
    pdoStanzaToMsgIds.delete(stanzaId);
  }

  return { decodedMessages, rejectedMsgIds };
}

export async function sendImmediateViewOncePdo(
  sock: WASocket,
  candidates: WAMessageKey[],
  options?: { force?: boolean; maxCandidates?: number }
): Promise<boolean> {
  const unique: WAMessageKey[] = [];
  const seen = new Set<string>();
  for (const k of candidates) {
    const clean = sanitizeMessageKeyForPdo(k);
    if (!clean?.id || !clean?.remoteJid) continue;
    const sig = `${clean.remoteJid}|${Boolean(clean.fromMe)}|${clean.participant || ''}|${clean.id}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    unique.push(clean);
  }
  if (unique.length === 0) return false;

  const primaryId = unique[0].id!;
  const existingRecord = unavailableViewOnceKeys.get(primaryId);
  if (!options?.force && existingRecord) {
    if (existingRecord.pdoStatus === 'received') return false;
    if (existingRecord.lastPdoSentAt && Date.now() - existingRecord.lastPdoSentAt < 3000) {
      return false;
    }
  }

  if (existingRecord) {
    existingRecord.pdoStatus = 'pending';
    existingRecord.lastPdoSentAt = Date.now();
    if (!existingRecord.pendingPdoStanzas) {
      existingRecord.pendingPdoStanzas = new Set<string>();
    }
  }

  await seedSocketPlaceholderCacheEntry(sock, primaryId, {
    key: {
      ...unique[0],
      ...(existingRecord?.altKeys?.[0]?.participant
        ? { participantAlt: existingRecord.altKeys[0].participant }
        : {}),
    },
    ...(existingRecord?.timestampSec ? { messageTimestamp: existingRecord.timestampSec } : {}),
  });

  const limit = Math.max(1, Math.min(options?.maxCandidates ?? (options?.force ? 4 : 2), unique.length));

  if (typeof sock.sendPeerDataOperationMessage === 'function') {
    let anySent = false;
    // Send individual single-key PDO requests so a mismatched PN/LID entry
    // does not invalidate the remaining key variants on the primary phone.
    for (const candidateKey of unique.slice(0, limit)) {
      try {
        const stanzaId = await sock.sendPeerDataOperationMessage({
          placeholderMessageResendRequest: [{ messageKey: candidateKey }],
          peerDataOperationRequestType:
            proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND,
        });
        if (typeof stanzaId === 'string' && stanzaId) {
          const ids = Array.from(new Set(unique.map((k) => k.id!).filter(Boolean)));
          pdoStanzaToMsgIds.set(stanzaId, ids);
          for (const id of ids) {
            const rec = unavailableViewOnceKeys.get(id);
            if (rec) {
              if (!rec.pendingPdoStanzas) rec.pendingPdoStanzas = new Set<string>();
              rec.pendingPdoStanzas.add(stanzaId);
            }
          }
          if (pdoStanzaToMsgIds.size > 300) {
            const oldest = pdoStanzaToMsgIds.keys().next().value;
            if (oldest) pdoStanzaToMsgIds.delete(oldest);
          }
        }
        anySent = true;
      } catch {
        // Try next candidate or fallback below
      }
    }
    if (anySent) return true;
  }

  if (typeof sock.requestPlaceholderResend === 'function') {
    await clearSocketPlaceholderCacheEntry(sock, primaryId);
    void sock.requestPlaceholderResend(unique[0]).catch(() => {});
    return true;
  }

  return false;
}

function getViewOnceDiskDir(): string {
  const dir = path.join(resolveDataDir(), 'viewonce_cache');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function safeCacheId(msgId: string): string {
  return msgId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 96);
}

async function persistViewOnceToDisk(msgId: string, entry: CachedViewOnceEntry): Promise<void> {
  try {
    const dir = getViewOnceDiskDir();
    const id = safeCacheId(msgId);
    const binPath = path.join(dir, `${id}.bin`);
    const metaPath = path.join(dir, `${id}.json`);
    const meta = {
      type: entry.type,
      mimetype: entry.mimetype,
      caption: entry.caption,
      ptt: entry.ptt,
      seconds: entry.seconds,
      savedAt: Date.now(),
    };
    await Promise.all([
      fs.promises.writeFile(binPath, entry.buffer),
      fs.promises.writeFile(metaPath, JSON.stringify(meta), 'utf-8'),
    ]);

    // Auto-prune old View-Once files beyond 45 entries
    const files = await fs.promises.readdir(dir).catch(() => []);
    const metas = files.filter((f) => f.endsWith('.json'));
    if (metas.length > MAX_VIEW_ONCE_CACHE_ITEMS) {
      const stats = await Promise.all(
        metas.map(async (f) => ({
          name: f,
          mtime: (await fs.promises.stat(path.join(dir, f)).catch(() => ({ mtimeMs: 0 }))).mtimeMs,
        }))
      );
      stats.sort((a, b) => a.mtime - b.mtime);
      for (const old of stats.slice(0, stats.length - MAX_VIEW_ONCE_CACHE_ITEMS)) {
        const stem = old.name.replace(/\.json$/, '');
        await fs.promises.unlink(path.join(dir, `${stem}.json`)).catch(() => {});
        await fs.promises.unlink(path.join(dir, `${stem}.bin`)).catch(() => {});
      }
    }
  } catch {
    // Non-fatal disk cache failure
  }
}

function readViewOnceFromDisk(msgId: string): CachedViewOnceEntry | undefined {
  if (!msgId) return undefined;
  try {
    const dir = getViewOnceDiskDir();
    const id = safeCacheId(msgId);
    const metaPath = path.join(dir, `${id}.json`);
    const binPath = path.join(dir, `${id}.bin`);
    if (!fs.existsSync(metaPath) || !fs.existsSync(binPath)) return undefined;
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as Partial<CachedViewOnceEntry>;
    const buffer = fs.readFileSync(binPath);
    if (!buffer.length || !meta.type) return undefined;
    const entry: CachedViewOnceEntry = {
      type: meta.type,
      buffer,
      mimetype: meta.mimetype,
      caption: meta.caption,
      ptt: meta.ptt,
      seconds: meta.seconds,
    };
    viewOnceMediaCache.set(`id:${msgId}`, entry);
    return entry;
  } catch {
    return undefined;
  }
}

export function cacheRecoveredViewOnceBuffer(
  chatId: string,
  msgId: string,
  entry: CachedViewOnceEntry
): void {
  if (!msgId || !entry.buffer || entry.buffer.length === 0) return;
  if (entry.buffer.length > MAX_VIEW_ONCE_CACHE_BYTES) return;
  const bareChat = chatId ? normalizeBareJid(chatId) : '';
  if (bareChat) {
    viewOnceMediaCache.set(`${bareChat}:${msgId}`, entry);
  }
  viewOnceMediaCache.set(`id:${msgId}`, entry);
  while (viewOnceMediaCache.size > MAX_VIEW_ONCE_CACHE_ITEMS * 2) {
    const oldest = viewOnceMediaCache.keys().next().value;
    if (!oldest) break;
    viewOnceMediaCache.delete(oldest);
  }
  void persistViewOnceToDisk(msgId, entry);
}

export function getCachedViewOnceMedia(
  chatId: string,
  msgId: string
): CachedViewOnceEntry | undefined {
  if (!msgId) return undefined;
  const bareChat = normalizeBareJid(chatId);
  return (
    viewOnceMediaCache.get(`${bareChat}:${msgId}`) ||
    viewOnceMediaCache.get(`${chatId}:${msgId}`) ||
    viewOnceMediaCache.get(`id:${msgId}`) ||
    readViewOnceFromDisk(msgId)
  );
}

export async function waitForViewOnceInflight(msgId: string): Promise<void> {
  const pending = viewOnceInflight.get(msgId);
  if (pending) {
    await pending.catch(() => {});
  }
}

function serializeMediaFieldsForDisk(inner: proto.IMessage): Record<string, unknown> | null {
  for (const field of ['imageMessage', 'videoMessage', 'ptvMessage', 'audioMessage'] as const) {
    const m = inner[field];
    if (!m) continue;
    const keyBuf = toBinaryBuffer(m.mediaKey);
    const encSha = toBinaryBuffer(m.fileEncSha256);
    const sha = toBinaryBuffer(m.fileSha256);
    return {
      field,
      payload: {
        url: typeof m.url === 'string' ? m.url : undefined,
        directPath: typeof m.directPath === 'string' ? m.directPath : undefined,
        mimetype: typeof m.mimetype === 'string' ? m.mimetype : undefined,
        caption: 'caption' in m && typeof m.caption === 'string' ? m.caption : undefined,
        ptt: 'ptt' in m ? m.ptt : undefined,
        seconds: 'seconds' in m ? m.seconds : undefined,
        mediaKey: keyBuf ? Buffer.from(keyBuf).toString('base64') : undefined,
        fileEncSha256: encSha ? Buffer.from(encSha).toString('base64') : undefined,
        fileSha256: sha ? Buffer.from(sha).toString('base64') : undefined,
        viewOnce: true,
      },
    };
  }
  return null;
}

async function persistViewOnceMetaToDisk(msg: WAMessage, inner: proto.IMessage): Promise<void> {
  const msgId = msg.key?.id;
  if (!msgId) return;
  const serialized = serializeMediaFieldsForDisk(inner);
  if (!serialized) return;
  try {
    const dir = getViewOnceDiskDir();
    const id = safeCacheId(msgId);
    const origPath = path.join(dir, `${id}.orig.json`);
    await fs.promises.writeFile(
      origPath,
      JSON.stringify({ key: msg.key, ...serialized, savedAt: Date.now() }),
      'utf-8'
    );
  } catch {
    // Non-fatal metadata persistence error
  }
}

export function getCachedViewOnceMeta(msgId: string): WAMessage | undefined {
  if (!msgId) return undefined;
  try {
    const dir = getViewOnceDiskDir();
    const id = safeCacheId(msgId);
    const origPath = path.join(dir, `${id}.orig.json`);
    if (!fs.existsSync(origPath)) return undefined;
    const raw = JSON.parse(fs.readFileSync(origPath, 'utf-8')) as {
      key?: WAMessage['key'];
      field?: 'imageMessage' | 'videoMessage' | 'ptvMessage' | 'audioMessage';
      payload?: Record<string, unknown>;
    };
    if (!raw?.field || !raw?.payload) return undefined;
    const p = { ...raw.payload };
    if (typeof p.mediaKey === 'string') p.mediaKey = Buffer.from(p.mediaKey, 'base64');
    if (typeof p.fileEncSha256 === 'string') p.fileEncSha256 = Buffer.from(p.fileEncSha256, 'base64');
    if (typeof p.fileSha256 === 'string') p.fileSha256 = Buffer.from(p.fileSha256, 'base64');
    return {
      key: raw.key || { id: msgId },
      message: { [raw.field]: p } as proto.IMessage,
    };
  } catch {
    return undefined;
  }
}

export async function precacheViewOnceMedia(
  sock: WASocket,
  msg: WAMessage,
  options?: { forceCache?: boolean }
): Promise<void> {
  const chatId = msg.key?.remoteJid;
  const msgId = msg.key?.id;
  if (!chatId || !msgId || !msg.message) return;
  const isKnownViewOnce =
    Boolean(options?.forceCache) ||
    isViewOnceMediaMessage(msg.message) ||
    unavailableViewOnceKeys.has(msgId);
  if (!isKnownViewOnce) return;

  const idKey = `id:${msgId}`;
  if (viewOnceMediaCache.has(idKey) || viewOnceInflight.has(msgId)) return;

  const inner =
    unwrapViewOnce(msg.message) ||
    (isKnownViewOnce ? unwrapMessage(msg.message) || msg.message : null);
  if (!inner || !hasValidMediaPayload(inner)) return;

  const mediaType = detectMediaType(inner);
  if (mediaType !== 'image' && mediaType !== 'video' && mediaType !== 'audio') return;

  markViewOncePdoOutcome(msgId, 'received');
  // Immediately persist raw mediaKey/directPath metadata so restarts never lose it
  void persistViewOnceMetaToDisk(msg, inner);

  const task = (async () => {
    try {
      let buf: Buffer | null = null;
      let lastErr: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          buf = await downloadMessageMedia(sock, {
            key: msg.key,
            message: inner,
          });
          if (buf && buf.length > 0) break;
        } catch (err) {
          lastErr = err;
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 900));
          }
        }
      }
      if (!buf || buf.length === 0) {
        if (lastErr) {
          logger.warn('viewOnce', `Precache download deferred for ${msgId}: ${(lastErr as Error).message}`);
        }
        return;
      }
      if (buf.length > MAX_VIEW_ONCE_CACHE_BYTES) return;

      const entry: CachedViewOnceEntry = {
        type: mediaType,
        buffer: buf,
        mimetype:
          inner.audioMessage?.mimetype ||
          inner.videoMessage?.mimetype ||
          inner.ptvMessage?.mimetype ||
          inner.imageMessage?.mimetype ||
          undefined,
        caption:
          inner.imageMessage?.caption ||
          inner.videoMessage?.caption ||
          undefined,
        ptt: inner.audioMessage ? inner.audioMessage.ptt !== false : undefined,
        seconds:
          inner.audioMessage?.seconds ||
          inner.videoMessage?.seconds ||
          inner.ptvMessage?.seconds ||
          undefined,
      };

      cacheRecoveredViewOnceBuffer(chatId, msgId, entry);
    } catch (err) {
      logger.warn('viewOnce', `Precache error for ${msgId}: ${(err as Error).message}`);
    } finally {
      viewOnceInflight.delete(msgId);
    }
  })();

  viewOnceInflight.set(msgId, task);
  await task;
}

export async function convertMediaToWebpSticker(inputBuffer: Buffer, isVideo: boolean): Promise<Buffer> {
  const hasFfmpeg = await isFfmpegAvailable();
  if (!hasFfmpeg) {
    throw new Error('FFmpeg is not installed on this server. Install ffmpeg to convert images/videos into WebP stickers.');
  }

  const bin = resolveFfmpegBin();
  const tmpDir = os.tmpdir();
  const id = `fkmd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const inPath = path.join(tmpDir, `${id}.${isVideo ? 'mp4' : 'png'}`);
  const outPath = path.join(tmpDir, `${id}.webp`);

  try {
    await fs.promises.writeFile(inPath, inputBuffer);
    const args = isVideo
      ? [
          '-y',
          '-i', inPath,
          '-vcodec', 'libwebp',
          '-vf', "scale='min(512,iw)':min'(512,ih)':force_original_aspect_ratio=decrease,fps=15,pad=512:512:-1:-1:color=white@0.0",
          '-loop', '0',
          '-ss', '00:00:00',
          '-t', '00:00:08',
          '-preset', 'default',
          '-an',
          '-vsync', '0',
          outPath,
        ]
      : [
          '-y',
          '-i', inPath,
          '-vcodec', 'libwebp',
          '-vf', "scale='min(512,iw)':min'(512,ih)':force_original_aspect_ratio=decrease,pad=512:512:-1:-1:color=white@0.0",
          '-lossless', '1',
          '-preset', 'default',
          '-an',
          '-vsync', '0',
          outPath,
        ];

    await execFileAsync(bin, args, { timeout: 20000 });
    return await fs.promises.readFile(outPath);
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
    await fs.promises.unlink(outPath).catch(() => {});
  }
}

export async function convertStickerToPng(webpBuffer: Buffer): Promise<Buffer> {
  const hasFfmpeg = await isFfmpegAvailable();
  if (!hasFfmpeg) {
    throw new Error('FFmpeg is not installed on this server. Install ffmpeg to convert WebP stickers back to PNG.');
  }

  const bin = resolveFfmpegBin();
  const tmpDir = os.tmpdir();
  const id = `fkmd_img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const inPath = path.join(tmpDir, `${id}.webp`);
  const outPath = path.join(tmpDir, `${id}.png`);

  try {
    await fs.promises.writeFile(inPath, webpBuffer);
    await execFileAsync(bin, ['-y', '-i', inPath, outPath], { timeout: 15000 });
    return await fs.promises.readFile(outPath);
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
    await fs.promises.unlink(outPath).catch(() => {});
  }
}

export function detectMediaType(message: proto.IMessage | null | undefined): 'image' | 'video' | 'sticker' | 'audio' | 'unknown' {
  if (!message) return 'unknown';
  if (message.imageMessage) return 'image';
  if (message.videoMessage || message.ptvMessage) return 'video';
  if (message.audioMessage) return 'audio';
  if (message.stickerMessage) return 'sticker';
  const type = getContentType(message);
  if (type === 'imageMessage') return 'image';
  if (type === 'videoMessage' || type === 'ptvMessage') return 'video';
  if (type === 'stickerMessage') return 'sticker';
  if (type === 'audioMessage') return 'audio';
  return 'unknown';
}

function splitTtsChunks(text: string, maxLen = 180): string[] {
  const words = text.trim().split(/\s+/);
  const chunks: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word.slice(0, maxLen);
    } else if (current.length + 1 + word.length <= maxLen) {
      current += ` ${word}`;
    } else {
      chunks.push(current);
      current = word.slice(0, maxLen);
    }
  }
  if (current) chunks.push(current);
  return chunks.slice(0, 4);
}

function computePcmWaveformAndSeconds(pcmBuffer: Buffer, sampleRate = 8000): {
  seconds: number;
  waveform: Uint8Array;
} {
  const totalSamples = Math.floor(pcmBuffer.length / 2);
  const seconds = Math.max(1, Math.round(totalSamples / sampleRate));
  const bars = 64;
  const waveform = new Uint8Array(bars);

  if (totalSamples < bars) {
    waveform.fill(35);
    return { seconds, waveform };
  }

  const blockSize = Math.max(1, Math.floor(totalSamples / bars));
  const amplitudes: number[] = [];
  let maxAmp = 1;

  for (let i = 0; i < bars; i += 1) {
    const startSample = i * blockSize;
    let sum = 0;
    let count = 0;
    for (let j = 0; j < blockSize && startSample + j < totalSamples; j += 1) {
      const val = Math.abs(pcmBuffer.readInt16LE((startSample + j) * 2));
      sum += val;
      count += 1;
    }
    const avg = count > 0 ? sum / count : 0;
    amplitudes.push(avg);
    if (avg > maxAmp) maxAmp = avg;
  }

  for (let i = 0; i < bars; i += 1) {
    waveform[i] = Math.min(100, Math.max(8, Math.round((amplitudes[i] / maxAmp) * 100)));
  }

  return { seconds, waveform };
}

export async function convertAudioPartsToWhatsAppVoice(
  audioParts: Buffer[],
  inputExt: 'mp3' | 'wav' | 'webm' | 'ogg' | 'm4a' | 'bin' = 'mp3'
): Promise<{
  buffer: Buffer;
  seconds: number;
  waveform: Uint8Array;
}> {
  const bin = resolveFfmpegBin();
  const tmpDir = os.tmpdir();
  const id = `fkmd_tts_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const partPaths: string[] = [];
  const concatListPath = path.join(tmpDir, `${id}_list.txt`);
  const outOggPath = path.join(tmpDir, `${id}.ogg`);
  const outPcmPath = path.join(tmpDir, `${id}.pcm`);

  try {
    for (let i = 0; i < audioParts.length; i += 1) {
      const p = path.join(tmpDir, `${id}_part${i}.${inputExt}`);
      await fs.promises.writeFile(p, audioParts[i]);
      partPaths.push(p);
    }

    let inputArgs: string[];
    if (partPaths.length === 1) {
      inputArgs = ['-i', partPaths[0]];
    } else {
      const listContent = partPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
      await fs.promises.writeFile(concatListPath, listContent, 'utf-8');
      inputArgs = ['-f', 'concat', '-safe', '0', '-i', concatListPath];
    }

    // 1. Produce clean WhatsApp-compliant OGG/Opus PTT voice note
    await execFileAsync(
      bin,
      [
        '-y',
        ...inputArgs,
        '-map_metadata', '-1',
        '-vn',
        '-c:a', 'libopus',
        '-application', 'audio',
        '-b:a', '48k',
        '-ar', '48000',
        '-ac', '1',
        '-avoid_negative_ts', 'make_zero',
        '-f', 'ogg',
        outOggPath,
      ],
      { timeout: 18000 }
    );

    // 2. Decode the generated OGG to lightweight 8kHz mono s16le PCM to compute exact seconds + waveform
    await execFileAsync(
      bin,
      ['-y', '-i', outOggPath, '-f', 's16le', '-ac', '1', '-ar', '8000', outPcmPath],
      { timeout: 12000 }
    );

    const [oggBuffer, pcmBuffer] = await Promise.all([
      fs.promises.readFile(outOggPath),
      fs.promises.readFile(outPcmPath),
    ]);
    const { seconds, waveform } = computePcmWaveformAndSeconds(pcmBuffer, 8000);

    return { buffer: oggBuffer, seconds, waveform };
  } finally {
    await Promise.all([
      ...partPaths.map((p) => fs.promises.unlink(p).catch(() => {})),
      fs.promises.unlink(concatListPath).catch(() => {}),
      fs.promises.unlink(outOggPath).catch(() => {}),
      fs.promises.unlink(outPcmPath).catch(() => {}),
    ]);
  }
}

export async function convertAudioToOggOpus(mp3Buffer: Buffer): Promise<Buffer> {
  const res = await convertAudioPartsToWhatsAppVoice([mp3Buffer]);
  return res.buffer;
}

export async function convertWebAudioToWhatsAppVoice(
  audioBuffer: Buffer,
  mimeType?: string
): Promise<{
  buffer: Buffer;
  seconds: number;
  waveform: Uint8Array;
}> {
  const mt = String(mimeType || '').toLowerCase();
  const ext: 'mp3' | 'wav' | 'webm' | 'ogg' | 'm4a' | 'bin' = mt.includes('webm')
    ? 'webm'
    : mt.includes('ogg') || mt.includes('opus')
      ? 'ogg'
      : mt.includes('wav')
        ? 'wav'
        : mt.includes('mp4') || mt.includes('m4a') || mt.includes('aac')
          ? 'm4a'
          : mt.includes('mpeg') || mt.includes('mp3')
            ? 'mp3'
            : 'bin';
  return convertAudioPartsToWhatsAppVoice([audioBuffer], ext);
}

export async function synthesizeTtsVoiceNote(
  rawText: string,
  langHint?: string
): Promise<{
  buffer: Buffer;
  mimetype: string;
  ptt: boolean;
  lang: string;
  seconds?: number;
  waveform?: Uint8Array;
}> {
  const clean = rawText.trim().slice(0, 650);
  if (!clean) {
    throw new Error('Provide text or reply to a message for `.tts`.');
  }

  const detectedLang = langHint || (/[\u0600-\u06FF]/.test(clean) ? 'ur' : 'ur-PK');

  // Prefer the configured ElevenLabs Voice ID (e.g. ELEVENLABS_VOICE_ID) whenever available
  try {
    const { isElevenLabsConfigured } = await import('./voiceChanger.ts');
    if (isElevenLabsConfigured()) {
      const { synthesizeJarvisFemaleVoice } = await import('./jarvisService.ts');
      const elVoice = await synthesizeJarvisFemaleVoice(clean, { includePromo: false });
      if (elVoice && elVoice.buffer.length > 0) {
        return {
          buffer: elVoice.buffer,
          mimetype: elVoice.mimetype,
          ptt: elVoice.ptt,
          lang: detectedLang,
          seconds: elVoice.seconds,
          waveform: elVoice.waveform,
        };
      }
    }
  } catch {
    // Fall through cleanly to Gemini TTS
  }

  // Fallback to natural Pakistani female voice via Gemini 3.8 Flash TTS when ElevenLabs is unavailable
  if (isGeminiConfigured()) {
    const wavBuffer = await synthesizePakistaniFemaleTts(clean);
    const hasFfmpeg = await isFfmpegAvailable();
    if (hasFfmpeg) {
      const voice = await convertAudioPartsToWhatsAppVoice([wavBuffer], 'wav');
      return {
        buffer: voice.buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        lang: detectedLang,
        seconds: voice.seconds,
        waveform: voice.waveform,
      };
    }
    return {
      buffer: wavBuffer,
      mimetype: 'audio/wav',
      ptt: false,
      lang: detectedLang,
    };
  }

  // Real HTTP TTS fallback when GEMINI_API_KEY is not present
  const fallbackLang = langHint || (/[\u0600-\u06FF]/.test(clean) ? 'ur' : 'en');
  const chunks = splitTtsChunks(clean, 180);
  const audioParts: Buffer[] = [];

  for (const chunk of chunks) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(
      chunk
    )}&tl=${encodeURIComponent(fallbackLang)}&client=tw-ob`;

    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`TTS speech service returned HTTP ${res.status}`);
    }
    const arr = await res.arrayBuffer();
    if (arr.byteLength > 0) {
      audioParts.push(Buffer.from(arr));
    }
  }

  if (audioParts.length === 0) {
    throw new Error('Could not synthesize voice audio for that text.');
  }

  const hasFfmpeg = await isFfmpegAvailable();
  if (hasFfmpeg) {
    try {
      const voice = await convertAudioPartsToWhatsAppVoice(audioParts, 'mp3');
      return {
        buffer: voice.buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        lang: fallbackLang,
        seconds: voice.seconds,
        waveform: voice.waveform,
      };
    } catch {
      // Fallback cleanly below
    }
  }

  return {
    buffer: audioParts[0],
    mimetype: 'audio/mpeg',
    ptt: false,
    lang: fallbackLang,
  };
}

export async function applyBassBoostEffect(
  inputBuffer: Buffer,
  isVideo: boolean
): Promise<Buffer> {
  const hasFfmpeg = await isFfmpegAvailable();
  if (!hasFfmpeg) {
    throw new Error('FFmpeg is not installed on this server. Audio bass boost requires ffmpeg.');
  }

  const bin = resolveFfmpegBin();
  const tmpDir = os.tmpdir();
  const id = `fkmd_bass_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const inPath = path.join(tmpDir, `${id}.${isVideo ? 'mp4' : 'dat'}`);
  const outPath = path.join(tmpDir, `${id}_bass.mp3`);

  try {
    await fs.promises.writeFile(inPath, inputBuffer);
    await execFileAsync(
      bin,
      [
        '-y',
        '-i', inPath,
        '-vn',
        '-af', 'bass=g=16:f=95:w=0.6,acompressor=threshold=-12dB:ratio=3:attack=5:release=50',
        '-c:a', 'libmp3lame',
        '-b:a', '192k',
        '-ar', '44100',
        outPath,
      ],
      { timeout: 35000 }
    );
    const outBuf = await fs.promises.readFile(outPath);
    if (!outBuf.length) {
      throw new Error('Bass-boosted output audio was empty.');
    }
    return outBuf;
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
    await fs.promises.unlink(outPath).catch(() => {});
  }
}

export interface WebpStickerInspection {
  format: string;
  width?: number;
  height?: number;
  isAnimated: boolean;
  fileSizeBytes: number;
  packId?: string;
  packName?: string;
  packPublisher?: string;
  emojis?: string[];
}

export function inspectWebpStickerBuffer(buffer: Buffer): WebpStickerInspection {
  const result: WebpStickerInspection = {
    format: 'Unknown',
    isAnimated: false,
    fileSizeBytes: buffer.length,
  };

  if (
    buffer.length < 12 ||
    buffer.toString('ascii', 0, 4) !== 'RIFF' ||
    buffer.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    return result;
  }

  result.format = 'WEBP';
  let offset = 12;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString('ascii', offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    const dataEnd = Math.min(buffer.length, dataStart + chunkSize);
    const chunk = buffer.subarray(dataStart, dataEnd);

    if (chunkId === 'VP8X' && chunk.length >= 10) {
      const flags = chunk[0];
      if ((flags & 0x02) !== 0) result.isAnimated = true;
      result.width = (chunk.readUIntLE(4, 3) || 0) + 1;
      result.height = (chunk.readUIntLE(7, 3) || 0) + 1;
    } else if (chunkId === 'VP8 ' && chunk.length >= 10 && !result.width) {
      if (chunk[3] === 0x9d && chunk[4] === 0x01 && chunk[5] === 0x2a) {
        result.width = chunk.readUInt16LE(6) & 0x3fff;
        result.height = chunk.readUInt16LE(8) & 0x3fff;
      }
    } else if (chunkId === 'VP8L' && chunk.length >= 5 && !result.width) {
      if (chunk[0] === 0x2f) {
        const b1 = chunk[1];
        const b2 = chunk[2];
        const b3 = chunk[3];
        const b4 = chunk[4];
        result.width = 1 + (((b2 & 0x3f) << 8) | b1);
        result.height = 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6));
      }
    } else if (chunkId === 'ANIM') {
      result.isAnimated = true;
    } else if (chunkId === 'EXIF' && chunk.length > 0) {
      const utf8 = chunk.toString('utf8');
      const jsonStart = utf8.indexOf('{');
      const jsonEnd = utf8.lastIndexOf('}');
      if (jsonStart >= 0 && jsonEnd > jsonStart) {
        try {
          const parsed = JSON.parse(utf8.slice(jsonStart, jsonEnd + 1)) as Record<string, unknown>;
          if (typeof parsed['sticker-pack-id'] === 'string') {
            result.packId = parsed['sticker-pack-id'].trim();
          }
          if (typeof parsed['sticker-pack-name'] === 'string') {
            result.packName = parsed['sticker-pack-name'].trim();
          }
          if (typeof parsed['sticker-pack-publisher'] === 'string') {
            result.packPublisher = parsed['sticker-pack-publisher'].trim();
          }
          if (Array.isArray(parsed.emojis)) {
            result.emojis = parsed.emojis.map((e) => String(e)).filter(Boolean);
          }
        } catch {
          // Ignore malformed EXIF JSON
        }
      }
    }

    offset = dataStart + chunkSize + (chunkSize % 2);
  }

  return result;
}

const WELCOME_SHAYARIS: Array<[string, string]> = [
  [
    'Mehfil mein aapke aane se roshni si chha gayi,',
    'Khush-aamdeed hai aapko, har dil mein khushi sama gayi.',
  ],
  [
    'Phoolon ki tarah muskurate raho is mehfil mein,',
    'Aapka aana hamare group ki shaan aur badha gaya.',
  ],
  [
    'Naye dost aur nayi yaadein saath laaye ho aap,',
    'Dil ki gehraiyon se khush-aamdeed kehte hain hum aapko.',
  ],
  [
    'Sitare bhi aaj kuch zyada chamak rahe hain,',
    'Shayad is group mein ek naya dost shamil hua hai.',
  ],
  [
    'Aapke qadam pade toh mehfil aur haseen ho gayi,',
    'Khush raho hamesha, yeh dua hamari yaqeen ho gayi.',
  ],
  [
    'Har mulaqat ek khoobsurat kahani ban jaati hai,',
    'Aap jaise logon se hi toh group ki mehfil sajti hai.',
  ],
  [
    'Khushbu ki tarah fail jaaye aapka naam yahan,',
    'Dosti aur mohabbat ka mile har paigham yahan.',
  ],
  [
    'Aaj phir bahar aayi hai is mehfil ke aangan mein,',
    'Dil se swagat hai aapka hamari dosti ke chaman mein.',
  ],
  [
    'Muskurahat aapki sada yunhi barkarar rahe,',
    'Is group mein har pal khushiyon ki bahar rahe.',
  ],
  [
    'Door se aaye ho par dil ke paas lagte ho,',
    'Is pyare se group ke aap sabse khaas lagte ho.',
  ],
  [
    'Chaman mein ek naya phool aaj phir khil gaya,',
    'Humein apni mehfil mein ek aur pyara dost mil gaya.',
  ],
  [
    'Baaton mein mithaas aur dil mein pyaar rakhte hain,',
    'Naye mehmaan ka hum dil se istaqbaal karte hain.',
  ],
];

let welcomeShayariCursor = Math.floor(Math.random() * WELCOME_SHAYARIS.length);

export function pickWelcomeShayari(customText?: string): { line1: string; line2: string; text: string } {
  const cleaned = String(customText || '').trim();
  if (cleaned) {
    const parts = cleaned
      .split(/\r?\n|\s+\|\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length >= 2) {
      return {
        line1: parts[0],
        line2: parts.slice(1).join(' '),
        text: `${parts[0]}\n${parts.slice(1).join(' ')}`,
      };
    }
    const mid = Math.ceil(cleaned.length / 2);
    const splitAt = cleaned.indexOf(' ', mid);
    if (cleaned.length > 52 && splitAt > 15) {
      const l1 = cleaned.slice(0, splitAt).trim();
      const l2 = cleaned.slice(splitAt).trim();
      return { line1: l1, line2: l2, text: `${l1}\n${l2}` };
    }
    return { line1: cleaned, line2: '', text: cleaned };
  }

  welcomeShayariCursor = (welcomeShayariCursor + 1) % WELCOME_SHAYARIS.length;
  const [line1, line2] = WELCOME_SHAYARIS[welcomeShayariCursor];
  return { line1, line2, text: `${line1}\n${line2}` };
}

function sanitizeSvgText(raw: string): string {
  return raw
    .replace(/[\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/[\u2600-\u27BF\uFE00-\uFE0F\u200D]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function computeInitials(name: string, phone: string): string {
  const words = name
    .replace(/[^A-Za-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length >= 2) {
    return `${words[0][0]}${words[1][0]}`.toUpperCase();
  }
  if (words.length === 1 && words[0].length >= 2) {
    return words[0].slice(0, 2).toUpperCase();
  }
  if (words.length === 1) {
    return words[0][0].toUpperCase();
  }
  const digits = phone.replace(/\D/g, '');
  return digits.slice(-2) || 'FK';
}

export function resolveBundledWelcomeFonts(): string[] {
  const fontDir = path.resolve(process.cwd(), 'assets/fonts');
  const candidates = [
    path.join(fontDir, 'NotoSans-Regular.ttf'),
    path.join(fontDir, 'NotoSans-Bold.ttf'),
    path.join(fontDir, 'NotoSans-BoldItalic.ttf'),
  ];
  return candidates.filter((p) => fs.existsSync(p));
}

async function normalizeAvatarToPngDataUri(rawBuffer?: Buffer | null): Promise<string | null> {
  if (!rawBuffer || rawBuffer.length < 16) return null;

  const isPng =
    rawBuffer[0] === 0x89 &&
    rawBuffer[1] === 0x50 &&
    rawBuffer[2] === 0x4e &&
    rawBuffer[3] === 0x47;
  if (isPng) {
    return `data:image/png;base64,${rawBuffer.toString('base64')}`;
  }

  const isJpeg = rawBuffer[0] === 0xff && rawBuffer[1] === 0xd8 && rawBuffer[2] === 0xff;
  if (isJpeg) {
    return `data:image/jpeg;base64,${rawBuffer.toString('base64')}`;
  }

  // Convert WebP or other image formats via ffmpeg-static into crisp square PNG
  if (await isFfmpegAvailable()) {
    const tmpDir = os.tmpdir();
    const id = `fkmd_av_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const inPath = path.join(tmpDir, `${id}.img`);
    const outPath = path.join(tmpDir, `${id}.png`);
    try {
      await fs.promises.writeFile(inPath, rawBuffer);
      await execFileAsync(
        resolveFfmpegBin(),
        [
          '-y',
          '-i', inPath,
          '-vf', 'scale=260:260:force_original_aspect_ratio=increase,crop=260:260',
          '-frames:v', '1',
          outPath,
        ],
        { timeout: 10000 }
      );
      const pngBuf = await fs.promises.readFile(outPath);
      if (pngBuf.length > 0) {
        return `data:image/png;base64,${pngBuf.toString('base64')}`;
      }
    } catch {
      // Ignore malformed avatar image and fall back to initials avatar
    } finally {
      await Promise.all([
        fs.promises.unlink(inPath).catch(() => {}),
        fs.promises.unlink(outPath).catch(() => {}),
      ]);
    }
  }

  return null;
}

export async function generateWelcomeImageCard(params: {
  memberName: string;
  memberNumber: string;
  groupName: string;
  memberCount: number;
  avatarBuffer?: Buffer | null;
  groupAvatarBuffer?: Buffer | null;
  shayari?: string;
  botName?: string;
}): Promise<Buffer> {
  const cleanDigits = params.memberNumber.replace(/\D/g, '');
  const rawNameClean = sanitizeSvgText(params.memberName || '');
  const safeMemberName = (rawNameClean || (cleanDigits ? `+${cleanDigits}` : 'New Member')).slice(0, 26);
  const safeNumber = cleanDigits ? `+${cleanDigits}` : sanitizeSvgText(params.memberNumber || 'WhatsApp Member');
  const safeGroup = (sanitizeSvgText(params.groupName || '') || 'WhatsApp Group').slice(0, 32);
  const safeBot = (sanitizeSvgText(params.botName || '') || 'FADI KING MD').slice(0, 24);
  const initials = computeInitials(safeMemberName, cleanDigits || params.memberNumber);
  const shayari = pickWelcomeShayari(params.shayari);

  let avatarDataUri = await normalizeAvatarToPngDataUri(params.avatarBuffer);
  if (!avatarDataUri && params.groupAvatarBuffer) {
    avatarDataUri = await normalizeAvatarToPngDataUri(params.groupAvatarBuffer);
  }

  const nameFontSize = safeMemberName.length > 20 ? 36 : safeMemberName.length > 14 ? 42 : 46;
  const groupFontSize = safeGroup.length > 24 ? 22 : 25;
  const line1Clean = sanitizeSvgText(shayari.line1).slice(0, 68);
  const line2Clean = sanitizeSvgText(shayari.line2).slice(0, 68);
  const memberBadge = `MEMBER #${Math.max(1, params.memberCount)}`;

  const avatarMarkup = avatarDataUri
    ? `<image href="${avatarDataUri}" x="66" y="106" width="228" height="228" preserveAspectRatio="xMidYMid slice" clip-path="url(#avatarClip)" />`
    : `<circle cx="180" cy="220" r="114" fill="url(#avatarFallbackGrad)" />
       <text x="180" y="246" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="82" fill="#f8fafc">${escapeXml(initials)}</text>`;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="560" viewBox="0 0 1000 560">
  <defs>
    <linearGradient id="bgGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#05120d"/>
      <stop offset="55%" stop-color="#0a241b"/>
      <stop offset="100%" stop-color="#071813"/>
    </linearGradient>
    <linearGradient id="cardGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0b221a" stop-opacity="0.96"/>
      <stop offset="100%" stop-color="#071611" stop-opacity="0.98"/>
    </linearGradient>
    <linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#10b981"/>
      <stop offset="50%" stop-color="#34d399"/>
      <stop offset="100%" stop-color="#f59e0b"/>
    </linearGradient>
    <linearGradient id="avatarFallbackGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0f766e"/>
      <stop offset="100%" stop-color="#065f46"/>
    </linearGradient>
    <linearGradient id="accentLine" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#10b981"/>
      <stop offset="65%" stop-color="#fbbf24"/>
      <stop offset="100%" stop-color="#10b981" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="avatarClip">
      <circle cx="180" cy="220" r="114"/>
    </clipPath>
  </defs>

  <rect width="1000" height="560" fill="url(#bgGrad)"/>
  <circle cx="160" cy="110" r="190" fill="#10b981" fill-opacity="0.08"/>
  <circle cx="880" cy="450" r="210" fill="#f59e0b" fill-opacity="0.07"/>

  <rect x="24" y="24" width="952" height="512" rx="22" fill="url(#cardGrad)" stroke="#10b981" stroke-opacity="0.72" stroke-width="2.5"/>
  <rect x="34" y="34" width="932" height="492" rx="16" fill="none" stroke="#f59e0b" stroke-opacity="0.32" stroke-width="1"/>

  <circle cx="180" cy="220" r="124" fill="#06140f" stroke="url(#ringGrad)" stroke-width="6"/>
  <circle cx="180" cy="220" r="116" fill="none" stroke="#f59e0b" stroke-opacity="0.45" stroke-width="1.5"/>
  ${avatarMarkup}

  <rect x="342" y="60" width="278" height="34" rx="8" fill="#10b981" fill-opacity="0.16" stroke="#10b981" stroke-opacity="0.55" stroke-width="1"/>
  <text x="481" y="83" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="16" letter-spacing="1.8" fill="#34d399">WELCOME TO THE GROUP</text>

  <rect x="760" y="60" width="180" height="34" rx="8" fill="#f59e0b" fill-opacity="0.14" stroke="#f59e0b" stroke-opacity="0.5" stroke-width="1"/>
  <text x="850" y="83" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="15" letter-spacing="1.2" fill="#fbbf24">${escapeXml(memberBadge)}</text>

  <rect x="342" y="108" width="598" height="3" rx="1.5" fill="url(#accentLine)"/>

  <text x="342" y="168" font-family="Noto Sans" font-weight="700" font-size="${nameFontSize}" fill="#ffffff">${escapeXml(safeMemberName)}</text>
  <text x="342" y="218" font-family="Noto Sans" font-weight="700" font-size="27" fill="#fbbf24">${escapeXml(safeNumber)}</text>

  <text x="342" y="268" font-family="Noto Sans" font-weight="400" font-size="${groupFontSize}" fill="#94a3b8">Group: <tspan font-weight="700" fill="#e2e8f0">${escapeXml(safeGroup)}</tspan></text>
  <text x="342" y="308" font-family="Noto Sans" font-weight="400" font-size="19" fill="#6ee7b7">${escapeXml(safeBot.toUpperCase())}  |  OFFICIAL WELCOME CARD</text>

  <rect x="60" y="368" width="880" height="134" rx="14" fill="#06140f" fill-opacity="0.88" stroke="#10b981" stroke-opacity="0.38" stroke-width="1.2"/>
  <rect x="60" y="368" width="6" height="134" rx="3" fill="#f59e0b"/>
  <text x="86" y="398" font-family="Noto Sans" font-weight="700" font-size="14" letter-spacing="1.8" fill="#fbbf24">WELCOME SHAYARI</text>
  <text x="86" y="438" font-family="Noto Sans" font-weight="700" font-style="italic" font-size="22" fill="#f8fafc">${escapeXml(line1Clean)}</text>
  ${line2Clean ? `<text x="86" y="474" font-family="Noto Sans" font-weight="700" font-style="italic" font-size="22" fill="#a7f3d0">${escapeXml(line2Clean)}</text>` : ''}
</svg>`;

  const fontFiles = resolveBundledWelcomeFonts();
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 1000 },
    font: {
      fontFiles,
      loadSystemFonts: fontFiles.length === 0,
      defaultFontFamily: 'Noto Sans',
    },
  });

  const rendered = resvg.render();
  return Buffer.from(rendered.asPng());
}

export interface ParsedPayMessageInput {
  currency: string;
  amount1000: number;
  noteText: string;
  linkUrl?: string;
  finalText: string;
}

export function parsePayMessageInput(rawInput: string): ParsedPayMessageInput | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  let currency = 'USD';
  let amountValue = 375;
  let working = trimmed;

  // Support pipe-separated parts: "<amount?> | <link?> | <text?>"
  if (working.includes('|')) {
    const segments = working
      .split('|')
      .map((s) => s.trim())
      .filter(Boolean);
    const remaining: string[] = [];
    let amountParsed = false;
    for (const seg of segments) {
      if (!amountParsed) {
        const amtMatch = seg.match(/^(?:([A-Za-z]{2,4})\s*\$?|\$)\s*(\d+(?:\.\d{1,2})?)(?:\s*([A-Za-z]{3}))?$/);
        if (amtMatch) {
          const curRaw = (amtMatch[1] || amtMatch[3] || 'USD').toUpperCase();
          currency = curRaw === 'US' ? 'USD' : curRaw.length === 3 ? curRaw : 'USD';
          const num = Number(amtMatch[2]);
          if (Number.isFinite(num) && num > 0 && num <= 1_000_000) {
            amountValue = num;
            amountParsed = true;
            continue;
          }
        }
      }
      remaining.push(seg);
    }
    working = remaining.join(' ').trim();
  } else {
    // Support optional leading "$375 ..." or "PKR 500 ..." or "USD:375 ..."
    const leadMatch = working.match(
      /^(?:([A-Za-z]{2,4})[:\s]*\$?|\$\s*)(\d+(?:\.\d{1,2})?)\s+([\s\S]+)$/
    );
    if (leadMatch) {
      const curRaw = (leadMatch[1] || 'USD').toUpperCase();
      const validCurrencies = new Set(['USD', 'PKR', 'INR', 'EUR', 'GBP', 'AED', 'SAR', 'CAD', 'AUD', 'US']);
      if (!leadMatch[1] || validCurrencies.has(curRaw)) {
        const num = Number(leadMatch[2]);
        if (Number.isFinite(num) && num > 0 && num <= 1_000_000) {
          currency = curRaw === 'US' ? 'USD' : curRaw.length === 3 ? curRaw : 'USD';
          amountValue = num;
          working = leadMatch[3].trim();
        }
      }
    }
  }

  const foundUrl = extractFirstUrl(working) || undefined;
  let linkUrl = foundUrl;
  if (linkUrl && !/^https?:\/\//i.test(linkUrl)) {
    linkUrl = `https://${linkUrl}`;
  }

  let noteText = working;
  if (foundUrl && working.startsWith(foundUrl)) {
    // Handles ".paymsg https://chat.whatsapp.com/... hello"
    noteText = working.slice(foundUrl.length).trim();
  }

  const finalText = noteText
    ? linkUrl && !noteText.includes(foundUrl || '') && !noteText.includes(linkUrl)
      ? `${noteText}\n\n${linkUrl}`
      : noteText
    : linkUrl || '';

  if (!finalText) return null;

  return {
    currency,
    amount1000: Math.round(amountValue * 1000),
    noteText: noteText || linkUrl || '',
    ...(linkUrl ? { linkUrl } : {}),
    finalText,
  };
}

export function mergePayMessageInputs(
  cmdText: string,
  quotedText: string
): ParsedPayMessageInput | null {
  const cleanCmd = cmdText.trim();
  const cleanQuoted = quotedText.trim();
  if (!cleanCmd && !cleanQuoted) return null;
  if (!cleanCmd) return parsePayMessageInput(cleanQuoted);
  if (!cleanQuoted) return parsePayMessageInput(cleanCmd);

  const parsedCmd = parsePayMessageInput(cleanCmd);
  const parsedQuoted = parsePayMessageInput(cleanQuoted);
  if (!parsedCmd) return parsedQuoted;
  if (!parsedQuoted) return parsedCmd;

  const linkUrl = parsedCmd.linkUrl || parsedQuoted.linkUrl;
  const cmdIsOnlyUrl = Boolean(parsedCmd.linkUrl && parsedCmd.noteText === parsedCmd.linkUrl);
  const quotedIsOnlyUrl = Boolean(parsedQuoted.linkUrl && parsedQuoted.noteText === parsedQuoted.linkUrl);

  const textParts: string[] = [];
  if (!cmdIsOnlyUrl && parsedCmd.noteText) {
    textParts.push(parsedCmd.noteText);
  }
  if (!quotedIsOnlyUrl && parsedQuoted.noteText && !textParts.includes(parsedQuoted.noteText)) {
    textParts.push(parsedQuoted.noteText);
  }

  let combinedText = textParts.join('\n').trim();
  if (linkUrl) {
    const rawMatched = extractFirstUrl(combinedText);
    const hasLinkAlready =
      Boolean(rawMatched) || combinedText.includes(linkUrl);
    if (!combinedText) {
      combinedText = linkUrl;
    } else if (!hasLinkAlready) {
      combinedText = `${combinedText}\n\n${linkUrl}`;
    }
  }

  if (!combinedText) return null;

  return {
    currency: parsedCmd.currency,
    amount1000: parsedCmd.amount1000,
    noteText: textParts.join('\n').trim() || linkUrl || combinedText,
    ...(linkUrl ? { linkUrl } : {}),
    finalText: combinedText,
  };
}

export async function sendEncryptedPayMessage(
  sock: WASocket,
  params: {
    chatId: string;
    finalText: string;
    linkUrl?: string;
    currency?: string;
    amount1000?: number;
    requestFrom?: string;
  }
): Promise<{
  keyId: string;
  finalText: string;
  currency: string;
  amount1000: number;
  linkUrl?: string;
  requestFrom: string;
}> {
  const rawSelfJid = sock.user?.id || sock.authState?.creds?.me?.id || '';
  const botUserJid = rawSelfJid ? jidNormalizedUser(rawSelfJid) : '';
  const candidateFrom = params.requestFrom ? normalizeBareJid(params.requestFrom) : '';
  const requestFrom = candidateFrom.endsWith('@s.whatsapp.net')
    ? candidateFrom
    : botUserJid.endsWith('@s.whatsapp.net')
      ? botUserJid
      : '0@s.whatsapp.net';

  const currency = (params.currency || 'USD').toUpperCase();
  const amount1000 = Math.max(1000, Math.round(params.amount1000 || 375_000));
  const expiryTimestamp = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;

  const extendedTextMessage: proto.Message.IExtendedTextMessage = {
    text: params.finalText,
    ...(params.linkUrl
      ? {
          matchedText: params.linkUrl,
          canonicalUrl: params.linkUrl,
        }
      : {}),
  };

  const payload = proto.Message.fromObject({
    requestPaymentMessage: {
      currencyCodeIso4217: currency,
      amount1000,
      requestFrom,
      expiryTimestamp,
      amount: {
        value: amount1000,
        offset: 1000,
        currencyCode: currency,
      },
      noteMessage: {
        extendedTextMessage,
      },
    },
  });

  const waMsg = generateWAMessageFromContent(params.chatId, payload, {
    userJid: botUserJid || requestFrom,
  });

  if (!waMsg.message || !waMsg.key?.id) {
    throw new Error('Failed to encode encrypted payment message payload.');
  }

  await sock.relayMessage(params.chatId, waMsg.message, {
    messageId: waMsg.key.id,
    useCachedGroupMetadata: true,
  });

  return {
    keyId: waMsg.key.id,
    finalText: params.finalText,
    currency,
    amount1000,
    ...(params.linkUrl ? { linkUrl: params.linkUrl } : {}),
    requestFrom,
  };
}

export function injectWebpStickerExif(
  webpBuffer: Buffer,
  packName: string,
  packPublisher: string,
  emojis: string[] = ['👑']
): Buffer {
  if (
    webpBuffer.length < 16 ||
    webpBuffer.toString('ascii', 0, 4) !== 'RIFF' ||
    webpBuffer.toString('ascii', 8, 12) !== 'WEBP'
  ) {
    throw new Error('Input buffer is not a valid WebP sticker.');
  }

  const info = inspectWebpStickerBuffer(webpBuffer);
  const width = Math.max(1, info.width || 512);
  const height = Math.max(1, info.height || 512);

  const chunks: Array<{ id: string; data: Buffer }> = [];
  let offset = 12;
  let hasAlpha = false;
  let hasAnim = false;
  let vp8xChunkData: Buffer | null = null;

  while (offset + 8 <= webpBuffer.length) {
    const id = webpBuffer.toString('ascii', offset, offset + 4);
    const size = webpBuffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = Math.min(webpBuffer.length, start + size);
    const data = Buffer.from(webpBuffer.subarray(start, end));

    if (id === 'ALPH') hasAlpha = true;
    if (id === 'ANIM') hasAnim = true;

    if (id === 'EXIF') {
      // Strip old EXIF chunk so our new pack metadata replaces it cleanly
    } else if (id === 'VP8X' && data.length >= 10) {
      data[0] = data[0] | 0x08; // Enable EXIF flag bit
      vp8xChunkData = data;
      chunks.push({ id, data });
    } else {
      chunks.push({ id, data });
    }

    offset = start + size + (size % 2);
  }

  if (!vp8xChunkData) {
    const vp8x = Buffer.alloc(10, 0);
    let flags = 0x08;
    if (hasAlpha) flags |= 0x10;
    if (hasAnim) flags |= 0x02;
    vp8x[0] = flags;
    vp8x.writeUIntLE(Math.max(0, width - 1), 4, 3);
    vp8x.writeUIntLE(Math.max(0, height - 1), 7, 3);
    chunks.unshift({ id: 'VP8X', data: vp8x });
  }

  const metadataJson = JSON.stringify({
    'sticker-pack-id': `fkmd-${Date.now().toString(36)}`,
    'sticker-pack-name': packName.slice(0, 64) || 'FADI KING MD',
    'sticker-pack-publisher': packPublisher.slice(0, 64) || 'FADI KING MD',
    emojis: emojis.length > 0 ? emojis : ['👑'],
  });
  const jsonBuf = Buffer.from(metadataJson, 'utf8');
  const exifHeader = Buffer.from([
    0x49, 0x49, 0x2a, 0x00,
    0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57,
    0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00,
    0x00, 0x00,
  ]);
  exifHeader.writeUInt32LE(jsonBuf.length, 14);
  chunks.push({ id: 'EXIF', data: Buffer.concat([exifHeader, jsonBuf]) });

  const encodedChunks: Buffer[] = [];
  for (const ch of chunks) {
    const head = Buffer.alloc(8);
    head.write(ch.id, 0, 4, 'ascii');
    head.writeUInt32LE(ch.data.length, 4);
    encodedChunks.push(head, ch.data);
    if (ch.data.length % 2 === 1) {
      encodedChunks.push(Buffer.from([0x00]));
    }
  }

  const body = Buffer.concat(encodedChunks);
  const riffHead = Buffer.alloc(12);
  riffHead.write('RIFF', 0, 4, 'ascii');
  riffHead.writeUInt32LE(4 + body.length, 4);
  riffHead.write('WEBP', 8, 4, 'ascii');
  return Buffer.concat([riffHead, body]);
}

export async function applyBlurToImageBuffer(inputBuffer: Buffer, sigma = 8): Promise<Buffer> {
  if (!(await isFfmpegAvailable())) {
    throw new Error('FFmpeg is not available on this server to apply blur.');
  }
  const safeSigma = Math.max(1, Math.min(25, Number(sigma) || 8));
  const bin = resolveFfmpegBin();
  const tmpDir = os.tmpdir();
  const id = `fkmd_blur_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const inPath = path.join(tmpDir, `${id}.img`);
  const outPath = path.join(tmpDir, `${id}_blur.png`);

  try {
    await fs.promises.writeFile(inPath, inputBuffer);
    await execFileAsync(
      bin,
      ['-y', '-i', inPath, '-vf', `gblur=sigma=${safeSigma}:steps=2`, '-frames:v', '1', outPath],
      { timeout: 20000 }
    );
    return await fs.promises.readFile(outPath);
  } finally {
    await Promise.all([
      fs.promises.unlink(inPath).catch(() => {}),
      fs.promises.unlink(outPath).catch(() => {}),
    ]);
  }
}

export async function upscaleImageHd(inputBuffer: Buffer): Promise<Buffer> {
  if (!(await isFfmpegAvailable())) {
    throw new Error('FFmpeg is not available on this server to enhance image HD.');
  }
  const bin = resolveFfmpegBin();
  const tmpDir = os.tmpdir();
  const id = `fkmd_hd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const inPath = path.join(tmpDir, `${id}.img`);
  const outPath = path.join(tmpDir, `${id}_hd.jpg`);

  try {
    await fs.promises.writeFile(inPath, inputBuffer);
    await execFileAsync(
      bin,
      [
        '-y',
        '-i', inPath,
        '-vf',
        "scale='min(2560,iw*2)':'min(2560,ih*2)':force_original_aspect_ratio=decrease:flags=lanczos,unsharp=5:5:0.9:3:3:0.35,eq=contrast=1.05:saturation=1.06",
        '-q:v', '2',
        '-frames:v', '1',
        outPath,
      ],
      { timeout: 25000 }
    );
    return await fs.promises.readFile(outPath);
  } finally {
    await Promise.all([
      fs.promises.unlink(inPath).catch(() => {}),
      fs.promises.unlink(outPath).catch(() => {}),
    ]);
  }
}

export async function removeBackgroundFromImage(
  inputBuffer: Buffer
): Promise<{ buffer: Buffer; method: string; mimetype: string }> {
  const removeBgKey = (process.env.REMOVE_BG_API_KEY || '').trim();
  if (removeBgKey) {
    try {
      const form = new FormData();
      form.append('image_file', new Blob([new Uint8Array(inputBuffer)]), 'image.png');
      form.append('size', 'auto');
      const res = await fetch('https://api.remove.bg/v1.0/removebg', {
        method: 'POST',
        headers: { 'X-Api-Key': removeBgKey },
        body: form,
        signal: AbortSignal.timeout(25_000),
      });
      if (res.ok) {
        const arr = await res.arrayBuffer();
        if (arr.byteLength > 0) {
          return {
            buffer: Buffer.from(arr),
            method: 'remove.bg HD API',
            mimetype: 'image/png',
          };
        }
      }
    } catch {
      // Fall through cleanly to local FFmpeg edge-alpha cutout
    }
  }

  if (!(await isFfmpegAvailable())) {
    throw new Error('FFmpeg is not available on this server for background removal.');
  }

  const bin = resolveFfmpegBin();
  const tmpDir = os.tmpdir();
  const id = `fkmd_rmbg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const inPath = path.join(tmpDir, `${id}.img`);
  const normPngPath = path.join(tmpDir, `${id}_norm.png`);
  const rawPath = path.join(tmpDir, `${id}.rgba`);
  const outPngPath = path.join(tmpDir, `${id}_nobg.png`);

  try {
    await fs.promises.writeFile(inPath, inputBuffer);
    await execFileAsync(
      bin,
      [
        '-y',
        '-i', inPath,
        '-vf', "scale='min(720,iw)':'min(720,ih)':force_original_aspect_ratio=decrease",
        '-frames:v', '1',
        normPngPath,
      ],
      { timeout: 15000 }
    );

    const pngBuf = await fs.promises.readFile(normPngPath);
    if (pngBuf.length < 24 || pngBuf.toString('ascii', 1, 4) !== 'PNG') {
      throw new Error('Could not decode image dimensions.');
    }
    const width = pngBuf.readUInt32BE(16);
    const height = pngBuf.readUInt32BE(20);
    if (!width || !height || width * height > 2_000_000) {
      throw new Error('Image dimensions unsupported for background cutout.');
    }

    await execFileAsync(
      bin,
      ['-y', '-i', normPngPath, '-f', 'rawvideo', '-pix_fmt', 'rgba', rawPath],
      { timeout: 15000 }
    );
    const rgba = await fs.promises.readFile(rawPath);
    if (rgba.length < width * height * 4) {
      throw new Error('RGBA buffer size mismatch.');
    }

    const sampleCoords: Array<[number, number]> = [
      [0, 0],
      [width - 1, 0],
      [0, height - 1],
      [width - 1, height - 1],
      [Math.floor(width / 2), 0],
      [Math.floor(width / 2), height - 1],
      [0, Math.floor(height / 2)],
      [width - 1, Math.floor(height / 2)],
    ];

    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    for (const [sx, sy] of sampleCoords) {
      const idx = (sy * width + sx) * 4;
      sumR += rgba[idx];
      sumG += rgba[idx + 1];
      sumB += rgba[idx + 2];
    }
    const bgR = sumR / sampleCoords.length;
    const bgG = sumG / sampleCoords.length;
    const bgB = sumB / sampleCoords.length;

    const totalPixels = width * height;
    const visited = new Uint8Array(totalPixels);
    const queue = new Int32Array(totalPixels);
    let head = 0;
    let tail = 0;

    const enqueue = (px: number, py: number) => {
      if (px < 0 || py < 0 || px >= width || py >= height) return;
      const pos = py * width + px;
      if (visited[pos]) return;
      visited[pos] = 1;
      queue[tail++] = pos;
    };

    for (let x = 0; x < width; x += 1) {
      enqueue(x, 0);
      enqueue(x, height - 1);
    }
    for (let y = 1; y < height - 1; y += 1) {
      enqueue(0, y);
      enqueue(width - 1, y);
    }

    const hardDistSq = 46 * 46;
    const softDistSq = 68 * 68;

    while (head < tail) {
      const pos = queue[head++];
      const idx = pos * 4;
      const dr = rgba[idx] - bgR;
      const dg = rgba[idx + 1] - bgG;
      const db = rgba[idx + 2] - bgB;
      const distSq = dr * dr + dg * dg + db * db;

      if (distSq <= softDistSq) {
        if (distSq <= hardDistSq) {
          rgba[idx + 3] = 0;
        } else {
          const factor = (distSq - hardDistSq) / (softDistSq - hardDistSq);
          rgba[idx + 3] = Math.min(rgba[idx + 3], Math.round(factor * 180));
        }

        const x = pos % width;
        const y = Math.floor(pos / width);
        enqueue(x + 1, y);
        enqueue(x - 1, y);
        enqueue(x, y + 1);
        enqueue(x, y - 1);
      }
    }

    await fs.promises.writeFile(rawPath, rgba);
    await execFileAsync(
      bin,
      ['-y', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-i', rawPath, outPngPath],
      { timeout: 15000 }
    );
    const outBuf = await fs.promises.readFile(outPngPath);
    return {
      buffer: outBuf,
      method: 'Edge Alpha Cutout',
      mimetype: 'image/png',
    };
  } finally {
    await Promise.all([
      fs.promises.unlink(inPath).catch(() => {}),
      fs.promises.unlink(normPngPath).catch(() => {}),
      fs.promises.unlink(rawPath).catch(() => {}),
      fs.promises.unlink(outPngPath).catch(() => {}),
    ]);
  }
}

function wrapStickerWords(rawText: string, maxCharsPerLine = 13, maxLines = 4): string[] {
  const words = sanitizeSvgText(rawText).split(/\s+/).filter(Boolean);
  if (words.length === 0) return ['FADI KING'];
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (word.length > maxCharsPerLine && !current) {
      lines.push(word.slice(0, maxCharsPerLine));
      if (lines.length >= maxLines) break;
      continue;
    }
    const next = current ? `${current} ${word}` : word;
    if (next.length <= maxCharsPerLine) {
      current = next;
    } else {
      lines.push(current);
      if (lines.length >= maxLines) {
        current = '';
        break;
      }
      current = word.slice(0, maxCharsPerLine);
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines.slice(0, maxLines);
}

export async function renderTtpSticker(
  rawText: string,
  packName = 'FADI KING MD',
  packPublisher = 'TTP Sticker'
): Promise<Buffer> {
  const clean = sanitizeSvgText(rawText).slice(0, 72);
  if (!clean) {
    throw new Error('Provide text for `.ttp` sticker.');
  }

  const lines = wrapStickerWords(clean, 12, 4);
  const longestLine = Math.max(...lines.map((l) => l.length), 1);
  let fontSize = 90;
  if (longestLine >= 11 || lines.length >= 4) fontSize = 54;
  else if (longestLine >= 8 || lines.length >= 3) fontSize = 66;
  else if (longestLine >= 5 || lines.length === 2) fontSize = 78;

  const palettes: Array<[string, string, string]> = [
    ['#38bdf8', '#818cf8', '#f472b6'],
    ['#facc15', '#fb923c', '#ef4444'],
    ['#34d399', '#22d3ee', '#3b82f6'],
    ['#f43f5e', '#ec4899', '#a855f7'],
    ['#fde047', '#4ade80', '#2dd4bf'],
  ];
  const [c1, c2, c3] = palettes[Math.floor(Math.random() * palettes.length)];
  const lineHeight = Math.round(fontSize * 1.18);
  const totalHeight = lines.length * lineHeight;
  const startY = Math.round((512 - totalHeight) / 2 + fontSize * 0.85);

  const textElements = lines
    .map((line, i) => {
      const y = startY + i * lineHeight;
      return `
        <text x="256" y="${y + 4}" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="${fontSize}" fill="#020617" fill-opacity="0.72">${escapeXml(line)}</text>
        <text x="256" y="${y}" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="${fontSize}" fill="url(#ttpGrad)" stroke="#0f172a" stroke-width="11" stroke-linejoin="round" paint-order="stroke">${escapeXml(line)}</text>
      `;
    })
    .join('\n');

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
    <defs>
      <linearGradient id="ttpGrad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="${c1}"/>
        <stop offset="50%" stop-color="${c2}"/>
        <stop offset="100%" stop-color="${c3}"/>
      </linearGradient>
    </defs>
    ${textElements}
  </svg>`;

  const fontFiles = resolveBundledWelcomeFonts();
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 512 },
    font: {
      fontFiles,
      loadSystemFonts: fontFiles.length === 0,
      defaultFontFamily: 'Noto Sans',
    },
  });

  const pngBuf = Buffer.from(resvg.render().asPng());
  const webpBuf = await convertMediaToWebpSticker(pngBuf, false);
  return injectWebpStickerExif(webpBuf, packName, packPublisher, ['🎨']);
}

export async function renderEmojiMixFallbackPng(e1: string, e2: string): Promise<Buffer> {
  const clean1 = (e1 || '😀').slice(0, 6);
  const clean2 = (e2 || '😎').slice(0, 6);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
    <defs>
      <radialGradient id="mixBg" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="#facc15" stop-opacity="0.28"/>
        <stop offset="65%" stop-color="#ec4899" stop-opacity="0.16"/>
        <stop offset="100%" stop-color="#0f172a" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <circle cx="256" cy="256" r="230" fill="url(#mixBg)"/>
    <text x="195" y="295" text-anchor="middle" font-size="195" font-family="Noto Color Emoji, Apple Color Emoji, Segoe UI Emoji, Noto Sans">${escapeXml(clean1)}</text>
    <text x="320" y="325" text-anchor="middle" font-size="185" font-family="Noto Color Emoji, Apple Color Emoji, Segoe UI Emoji, Noto Sans">${escapeXml(clean2)}</text>
  </svg>`;

  const fontFiles = resolveBundledWelcomeFonts();
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'width', value: 512 },
    font: {
      fontFiles,
      loadSystemFonts: true,
      defaultFontFamily: 'Noto Sans',
    },
  });
  return Buffer.from(resvg.render().asPng());
}

export async function synthesizeTts2VoiceNote(
  rawText: string,
  langHint?: string
): Promise<{
  buffer: Buffer;
  mimetype: string;
  ptt: boolean;
  lang: string;
  voiceLabel: string;
  seconds?: number;
  waveform?: Uint8Array;
}> {
  const clean = rawText.trim().slice(0, 650);
  if (!clean) {
    throw new Error('Provide text or reply to a message for `.tts2`.');
  }

  const detectedLang = langHint || (/[\u0600-\u06FF]/.test(clean) ? 'ur' : 'en-GB');

  if (isGeminiConfigured()) {
    try {
      const wavBuffer = await synthesizeAlternateMaleTts(clean);
      const hasFfmpeg = await isFfmpegAvailable();
      if (hasFfmpeg) {
        const voice = await convertAudioPartsToWhatsAppVoice([wavBuffer], 'wav');
        return {
          buffer: voice.buffer,
          mimetype: 'audio/ogg; codecs=opus',
          ptt: true,
          lang: detectedLang,
          voiceLabel: 'Studio Male (Fenrir)',
          seconds: voice.seconds,
          waveform: voice.waveform,
        };
      }
      return {
        buffer: wavBuffer,
        mimetype: 'audio/wav',
        ptt: false,
        lang: detectedLang,
        voiceLabel: 'Studio Male (Fenrir)',
      };
    } catch {
      // Fall through cleanly to pitch-shaped Google TTS fallback
    }
  }

  const fallbackLang = langHint || (/[\u0600-\u06FF]/.test(clean) ? 'ur' : 'en-GB');
  const chunks = splitTtsChunks(clean, 180);
  const audioParts: Buffer[] = [];

  for (const chunk of chunks) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(
      chunk
    )}&tl=${encodeURIComponent(fallbackLang)}&client=tw-ob`;

    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      throw new Error(`TTS2 speech service returned HTTP ${res.status}`);
    }
    const arr = await res.arrayBuffer();
    if (arr.byteLength > 0) {
      audioParts.push(Buffer.from(arr));
    }
  }

  if (audioParts.length === 0) {
    throw new Error('Could not synthesize TTS2 voice audio for that text.');
  }

  if (await isFfmpegAvailable()) {
    const bin = resolveFfmpegBin();
    const tmpDir = os.tmpdir();
    const id = `fkmd_tts2_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const partPaths: string[] = [];
    const concatPath = path.join(tmpDir, `${id}_list.txt`);
    const deepMp3Path = path.join(tmpDir, `${id}_deep.mp3`);

    try {
      for (let i = 0; i < audioParts.length; i += 1) {
        const p = path.join(tmpDir, `${id}_p${i}.mp3`);
        await fs.promises.writeFile(p, audioParts[i]);
        partPaths.push(p);
      }
      let inputArgs: string[];
      if (partPaths.length === 1) {
        inputArgs = ['-i', partPaths[0]];
      } else {
        await fs.promises.writeFile(
          concatPath,
          partPaths.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'),
          'utf-8'
        );
        inputArgs = ['-f', 'concat', '-safe', '0', '-i', concatPath];
      }
      // Distinct deeper studio cadence (~0.86x pitch shift with tempo compensation)
      await execFileAsync(
        bin,
        [
          '-y',
          ...inputArgs,
          '-vn',
          '-af',
          'asetrate=24000*0.86,aresample=48000,atempo=1.14,bass=g=4:f=140',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '128k',
          deepMp3Path,
        ],
        { timeout: 15000 }
      );
      const deepMp3 = await fs.promises.readFile(deepMp3Path);
      const voice = await convertAudioPartsToWhatsAppVoice([deepMp3], 'mp3');
      return {
        buffer: voice.buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        lang: fallbackLang,
        voiceLabel: 'Deep Studio Voice',
        seconds: voice.seconds,
        waveform: voice.waveform,
      };
    } catch {
      const voice = await convertAudioPartsToWhatsAppVoice(audioParts, 'mp3');
      return {
        buffer: voice.buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        lang: fallbackLang,
        voiceLabel: 'Alternate Voice',
        seconds: voice.seconds,
        waveform: voice.waveform,
      };
    } finally {
      await Promise.all([
        ...partPaths.map((p) => fs.promises.unlink(p).catch(() => {})),
        fs.promises.unlink(concatPath).catch(() => {}),
        fs.promises.unlink(deepMp3Path).catch(() => {}),
      ]);
    }
  }

  return {
    buffer: audioParts[0],
    mimetype: 'audio/mpeg',
    ptt: false,
    lang: fallbackLang,
    voiceLabel: 'Alternate Voice',
  };
}




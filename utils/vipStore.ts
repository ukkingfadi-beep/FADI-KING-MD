import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  getEffectivePaidUsers,
  getEnvPaidUsers,
  loadConfig,
  normalizePaidUserEntry,
  normalizePhone,
  parsePaidUserEntries,
  saveConfig,
} from '../config/bot.config.ts';
import {
  dbGetSync,
  dbSeedSync,
  dbSetSync,
  migrateLegacyJsonIfMissing,
  persistStoreKeyNow,
  refreshStoreKeysFromRemote,
  registerDbHydrationHook,
  resolveDataDir,
} from './db.ts';
import { jidUserPart, normalizeBareJid } from './jidHelper.ts';

export type VipTier = 'owner' | 'diamond' | 'gold';

export interface VipUser {
  number: string;
  name: string;
  tier: VipTier;
  token: string;
  addedBy: string;
  addedAt: string;
  pairingCount: number;
  lastPairedAt?: string;
  active: boolean;
}

export interface PairedUserEntry {
  number: string;
  name: string;
  sessionId: string;
  status: 'connected' | 'offline' | 'logged_out';
  pairingCount: number;
  firstPairedAt: string;
  lastPairedAt: string;
}

export interface MutedUserEntry {
  expiresAt: number;
  reason?: string;
}

export interface AfkUserEntry {
  number: string;
  jid: string;
  name: string;
  reason: string;
  since: number;
}

export interface GroupConfig {
  groupId: string;
  antilink: boolean;
  antilinkMode?: 'off' | 'delete' | 'warn' | 'kick';
  antidelete?: boolean;
  antiScam?: boolean;
  antiStatusMention?: boolean;
  antiVirus?: boolean;
  antiVirusActivatedBy?: string;
  antiAdd?: boolean;
  antiForward?: boolean;
  antiMedia?: boolean;
  antiSticker?: boolean;
  antiBot?: boolean;
  antiPayMsg?: boolean;
  antiAdmin?: boolean;
  antiAdminKick?: boolean;
  antiKickAll?: boolean;
  gcStatusRemove?: boolean;
  gcStatusRemoveMode?: 'warn' | 'kick';
  slowModeSeconds?: number;
  mutedUsers?: Record<string, MutedUserEntry>;
  aiEnabled?: boolean;
  welcome: boolean;
  welcomeImg?: boolean;
  welcomeMessage?: string;
  goodbye: boolean;
  goodbyeMessage?: string;
  warnings?: Record<string, number>;
  antiScamWarnings?: Record<string, number>;
  gcStatusWarnings?: Record<string, number>;
  knownAdmins?: string[];
  knownAdminPns?: Record<string, string>;
}

export interface CommandTimingRule {
  delaySeconds: number;
  deleteAfterSeconds: number;
}

export interface BannedUserEntry {
  number: string;
  jid: string;
  reason?: string;
  bannedBy?: string;
  bannedAt: string;
}

export interface ProtectedPayMsgPayload {
  currency: string;
  amount1000: number;
  finalText: string;
  linkUrl?: string;
  requestFrom?: string;
}

export interface ProtectedPostEntry {
  msgId: string;
  chatId: string;
  text: string;
  repostCount: number;
  createdAt: number;
  paymsg?: ProtectedPayMsgPayload;
}

export interface BannedStickerEntry {
  sha256: string;
  label?: string;
  addedAt: string;
}

export interface PairingAuditEntry {
  id: string;
  number: string;
  status: 'authorized' | 'denied' | 'rate_limited' | 'error';
  reason: string;
  codePreview?: string;
  source: 'dashboard' | 'whatsapp_cmd';
  timestamp: string;
}

const dbDir = resolveDataDir();
const vipFile = path.join(dbDir, 'vip.json');
const groupsFile = path.join(dbDir, 'groups.json');
const pairingLogsFile = path.join(dbDir, 'pairing_logs.json');

export interface VoiceChangerChatSetting {
  enabled: boolean;
  preset?: string;
  enabledBy?: string;
  updatedAt: string;
}

export interface VoiceChangerConfig {
  enabledChats: Record<string, VoiceChangerChatSetting>;
  globalAutoFromMe: boolean;
  defaultPreset: string;
  triggerKeyword: string;
}

export interface RuntimeApiKeysConfig {
  elevenLabsApiKey?: string;
  geminiApiKey?: string;
  elevenLabsVoiceId?: string;
  migratedToHo2Voice?: boolean;
  updatedAt?: string;
}

function normalizeVoicePresetOrId(raw: string): string {
  const clean = raw.trim();
  if (!clean) return '';
  if (/^[A-Za-z0-9_-]{15,60}$/.test(clean)) {
    return clean;
  }
  return clean.toLowerCase();
}

const INITIAL_ENV_RUNTIME_KEYS = {
  elevenLabsApiKey: process.env.ELEVENLABS_API_KEY,
  geminiApiKey: process.env.GEMINI_API_KEY,
  elevenLabsVoiceId: process.env.ELEVENLABS_VOICE_ID,
  elevenLabsFemaleVoiceId: process.env.ELEVENLABS_FEMALE_VOICE_ID,
};

export function getInitialEnvRuntimeKeys() {
  return { ...INITIAL_ENV_RUNTIME_KEYS };
}

function syncRuntimeApiKeysToProcessEnv(keys: RuntimeApiKeysConfig): void {
  if (keys.elevenLabsApiKey) {
    process.env.ELEVENLABS_API_KEY = keys.elevenLabsApiKey;
  } else if (INITIAL_ENV_RUNTIME_KEYS.elevenLabsApiKey !== undefined) {
    process.env.ELEVENLABS_API_KEY = INITIAL_ENV_RUNTIME_KEYS.elevenLabsApiKey;
  } else {
    delete process.env.ELEVENLABS_API_KEY;
  }

  if (keys.geminiApiKey) {
    process.env.GEMINI_API_KEY = keys.geminiApiKey;
  } else if (INITIAL_ENV_RUNTIME_KEYS.geminiApiKey !== undefined) {
    process.env.GEMINI_API_KEY = INITIAL_ENV_RUNTIME_KEYS.geminiApiKey;
  } else {
    delete process.env.GEMINI_API_KEY;
  }

  if (keys.elevenLabsVoiceId) {
    process.env.ELEVENLABS_VOICE_ID = keys.elevenLabsVoiceId;
    process.env.ELEVENLABS_FEMALE_VOICE_ID = keys.elevenLabsVoiceId;
  } else {
    if (INITIAL_ENV_RUNTIME_KEYS.elevenLabsVoiceId !== undefined) {
      process.env.ELEVENLABS_VOICE_ID = INITIAL_ENV_RUNTIME_KEYS.elevenLabsVoiceId;
    } else {
      delete process.env.ELEVENLABS_VOICE_ID;
    }
    if (INITIAL_ENV_RUNTIME_KEYS.elevenLabsFemaleVoiceId !== undefined) {
      process.env.ELEVENLABS_FEMALE_VOICE_ID = INITIAL_ENV_RUNTIME_KEYS.elevenLabsFemaleVoiceId;
    } else {
      delete process.env.ELEVENLABS_FEMALE_VOICE_ID;
    }
  }
}

let vipsCache: VipUser[] | null = null;
let pairedUsersCache: PairedUserEntry[] | null = null;
let groupsCache: Record<string, GroupConfig> | null = null;
let pairingLogsCache: PairingAuditEntry[] | null = null;
let bannedStickersCache: BannedStickerEntry[] | null = null;
let bannedUsersCache: BannedUserEntry[] | null = null;
let protectedPostsCache: Record<string, ProtectedPostEntry> | null = null;
let afkUsersCache: Record<string, AfkUserEntry> | null = null;
let commandTimingsCache: Record<string, CommandTimingRule> | null = null;
let voiceChangerCache: VoiceChangerConfig | null = null;
let runtimeApiKeysCache: RuntimeApiKeysConfig | null = null;

registerDbHydrationHook(() => {
  vipsCache = null;
  pairedUsersCache = null;
  groupsCache = null;
  pairingLogsCache = null;
  bannedStickersCache = null;
  bannedUsersCache = null;
  protectedPostsCache = null;
  afkUsersCache = null;
  commandTimingsCache = null;
  voiceChangerCache = null;
  runtimeApiKeysCache = null;
  // Re-apply DB-persisted API keys & Voice ID to live process.env right after DB hydration
  try {
    vipStore.getRuntimeApiKeys();
  } catch {
    // Ignore early load miss before store initializes
  }
});

function readStoreKey<T>(key: string, legacyPath: string, fallback: T): T {
  const fromDb = dbGetSync<T>(key) ?? migrateLegacyJsonIfMissing<T>(key, legacyPath);
  if (fromDb !== null) return fromDb;
  dbSeedSync(key, fallback);
  return fallback;
}

function generateVipToken(): string {
  const random = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `FKMD-${random.slice(0, 4)}-${random.slice(4, 8)}`;
}

function getDefaultVips(): VipUser[] {
  const cfg = loadConfig();
  return [
    {
      number: cfg.ownerNumber,
      name: cfg.ownerName || 'FADI KING',
      tier: 'owner',
      token: 'FKMD-KING-0001',
      addedBy: 'system',
      addedAt: new Date().toISOString(),
      pairingCount: 0,
      active: true,
    },
  ];
}

function readGroupsMap(): Record<string, GroupConfig> {
  if (groupsCache) return groupsCache;
  groupsCache = readStoreKey<Record<string, GroupConfig>>('groups', groupsFile, {});
  return groupsCache;
}

export const vipStore = {
  listVips(): VipUser[] {
    if (vipsCache) return vipsCache;
    const vips = readStoreKey<VipUser[]>('vips', vipFile, getDefaultVips());
    const cfg = loadConfig();
    const normalizedOwner = normalizePhone(cfg.ownerNumber);
    let mutated = false;

    for (let i = 0; i < vips.length; i += 1) {
      const v = vips[i];
      if (v.tier === 'owner' && v.number !== normalizedOwner) {
        if (v.addedBy === 'system') {
          v.number = normalizedOwner;
          v.name = cfg.ownerName || v.name || 'FADI KING';
          v.active = true;
          mutated = true;
        } else {
          v.tier = 'diamond';
          mutated = true;
        }
      }
    }

    const hasOwner = vips.some((v) => v.number === normalizedOwner);
    if (!hasOwner && normalizedOwner) {
      vips.unshift({
        number: normalizedOwner,
        name: cfg.ownerName || 'FADI KING',
        tier: 'owner',
        token: 'FKMD-KING-0001',
        addedBy: 'system',
        addedAt: new Date().toISOString(),
        pairingCount: 0,
        active: true,
      });
      mutated = true;
    }

    if (mutated) {
      dbSetSync('vips', vips);
    }
    vipsCache = vips;
    return vips;
  },

  syncOwnerRecord(newOwnerNumber: string, newOwnerName?: string, previousOwnerNumber?: string): VipUser[] {
    const cleanNew = normalizePhone(newOwnerNumber);
    const cleanPrev = previousOwnerNumber ? normalizePhone(previousOwnerNumber) : '';
    const vips = [...this.listVips()];
    const resolvedName = (newOwnerName || '').trim() || loadConfig().ownerName || 'FADI KING';

    const existingNewIdx = vips.findIndex((v) => v.number === cleanNew);
    const prevOwnerIdx = vips.findIndex(
      (v) =>
        v.number !== cleanNew &&
        ((cleanPrev && v.number === cleanPrev && v.tier === 'owner') ||
          (v.tier === 'owner' && v.addedBy === 'system'))
    );

    // Demote any other owner-tier entries so old owner numbers do not retain stale owner status
    for (let i = 0; i < vips.length; i += 1) {
      if (vips[i].number !== cleanNew && vips[i].tier === 'owner' && i !== prevOwnerIdx) {
        vips[i] = { ...vips[i], tier: 'diamond' };
      }
    }

    if (existingNewIdx >= 0) {
      vips[existingNewIdx] = {
        ...vips[existingNewIdx],
        name: resolvedName,
        tier: 'owner',
        active: true,
      };
      if (prevOwnerIdx >= 0 && prevOwnerIdx !== existingNewIdx) {
        if (vips[prevOwnerIdx].addedBy === 'system') {
          vips.splice(prevOwnerIdx, 1);
        } else {
          vips[prevOwnerIdx] = { ...vips[prevOwnerIdx], tier: 'diamond' };
        }
      }
    } else if (prevOwnerIdx >= 0) {
      vips[prevOwnerIdx] = {
        ...vips[prevOwnerIdx],
        number: cleanNew,
        name: resolvedName,
        tier: 'owner',
        active: true,
      };
    } else if (cleanNew) {
      vips.unshift({
        number: cleanNew,
        name: resolvedName,
        tier: 'owner',
        token: 'FKMD-KING-0001',
        addedBy: 'system',
        addedAt: new Date().toISOString(),
        pairingCount: 0,
        active: true,
      });
    }

    vipsCache = vips;
    dbSetSync('vips', vips);
    return vips;
  },

  findVip(numberOrToken: string): VipUser | undefined {
    const cleaned = normalizePhone(numberOrToken);
    const trimmed = numberOrToken.trim().toUpperCase();
    return this.listVips().find(
      (v) => v.active && (v.number === cleaned || v.token.toUpperCase() === trimmed)
    );
  },

  isOwner(number: string): boolean {
    const cfg = loadConfig();
    const cleaned = normalizePhone(number);
    if (cleaned === cfg.ownerNumber) return true;
    const found = this.findVip(cleaned);
    return found?.tier === 'owner';
  },

  isVip(number: string): boolean {
    const cleaned = normalizePhone(number);
    return Boolean(this.findVip(cleaned));
  },

  isAuthorizedForPairing(targetNumber: string, accessToken?: string): { authorized: boolean; vip?: VipUser; reason: string } {
    const cfg = loadConfig();
    const cleaned = normalizePhone(targetNumber);

    if (!cfg.vipOnlyPairing) {
      return { authorized: true, reason: 'Open pairing mode active' };
    }

    const byNumber = this.findVip(cleaned);
    if (byNumber) {
      return { authorized: true, vip: byNumber, reason: `Verified ${byNumber.tier.toUpperCase()} VIP number` };
    }

    if (accessToken && accessToken.trim()) {
      const byToken = this.findVip(accessToken.trim());
      if (byToken) {
        return { authorized: true, vip: byToken, reason: `Verified via VIP Token (${byToken.tier.toUpperCase()})` };
      }
    }

    return {
      authorized: false,
      reason: `This number (+${cleaned}) is not on the FADI KING MD VIP whitelist. Enter an FKMD VIP Token or add it in Admin Panel → VIP Access.`,
    };
  },

  addVip(input: { number: string; name?: string; tier?: VipTier; addedBy?: string }): VipUser {
    const cleaned = normalizePhone(input.number);
    const vips = [...this.listVips()];
    const existingIndex = vips.findIndex((v) => v.number === cleaned);
    if (existingIndex >= 0) {
      vips[existingIndex] = {
        ...vips[existingIndex],
        name: input.name || vips[existingIndex].name,
        tier: input.tier || vips[existingIndex].tier,
        active: true,
      };
      vipsCache = vips;
      dbSetSync('vips', vips);
      return vips[existingIndex];
    }

    const created: VipUser = {
      number: cleaned,
      name: input.name?.trim() || `VIP ${cleaned.slice(-4)}`,
      tier: input.tier || 'gold',
      token: generateVipToken(),
      addedBy: input.addedBy || 'owner',
      addedAt: new Date().toISOString(),
      pairingCount: 0,
      active: true,
    };
    vips.push(created);
    vipsCache = vips;
    dbSetSync('vips', vips);
    return created;
  },

  removeVip(number: string): { removed: boolean; reason?: string } {
    const cfg = loadConfig();
    const cleaned = normalizePhone(number);
    if (cleaned === cfg.ownerNumber) {
      return { removed: false, reason: 'Primary owner cannot be removed from VIP list.' };
    }
    const vips = this.listVips();
    const filtered = vips.filter((v) => v.number !== cleaned);
    if (filtered.length === vips.length) {
      return { removed: false, reason: 'Number not found in VIP list.' };
    }
    vipsCache = filtered;
    dbSetSync('vips', filtered);
    return { removed: true };
  },

  recordPairingSuccess(number: string): void {
    const cleaned = normalizePhone(number);
    const vips = [...this.listVips()];
    const idx = vips.findIndex((v) => v.number === cleaned);
    if (idx >= 0) {
      vips[idx] = {
        ...vips[idx],
        pairingCount: vips[idx].pairingCount + 1,
        lastPairedAt: new Date().toISOString(),
      };
      vipsCache = vips;
      dbSetSync('vips', vips);
    }
  },

  listPairedUsers(): PairedUserEntry[] {
    if (pairedUsersCache) return [...pairedUsersCache];
    const fromDb = dbGetSync<PairedUserEntry[]>('paired_users') || [];
    pairedUsersCache = Array.isArray(fromDb) ? fromDb : [];
    return [...pairedUsersCache];
  },

  recordConnectedSession(input: {
    number: string;
    name?: string;
    sessionId: string;
    incrementCount?: boolean;
    status?: 'connected' | 'offline';
  }): PairedUserEntry | null {
    const cleaned = normalizePhone(input.number || '');
    if (!cleaned || cleaned.length < 7) return null;

    const list = this.listPairedUsers();
    const nowIso = new Date().toISOString();
    const cleanName = String(input.name || '').trim();
    const nextStatus = input.status || 'connected';

    const idx = list.findIndex((u) => u.number === cleaned);
    if (idx >= 0) {
      const existing = list[idx];
      const updated: PairedUserEntry = {
        ...existing,
        number: cleaned,
        name:
          cleanName && !cleanName.startsWith('+')
            ? cleanName
            : existing.name || cleanName || `+${cleaned}`,
        sessionId: input.sessionId || existing.sessionId,
        status: nextStatus,
        pairingCount: Math.max(
          existing.pairingCount || 0,
          input.incrementCount ? (existing.pairingCount || 0) + 1 : 1
        ),
        lastPairedAt: nextStatus === 'connected' ? nowIso : existing.lastPairedAt || nowIso,
      };
      list[idx] = updated;
      pairedUsersCache = list;
      dbSetSync('paired_users', list);
      return updated;
    }

    const created: PairedUserEntry = {
      number: cleaned,
      name: cleanName || `+${cleaned}`,
      sessionId: input.sessionId,
      status: nextStatus,
      pairingCount: 1,
      firstPairedAt: nowIso,
      lastPairedAt: nowIso,
    };
    list.push(created);
    pairedUsersCache = list;
    dbSetSync('paired_users', list);
    return created;
  },

  markSessionStatus(numberOrSessionId: string, status: 'connected' | 'offline' | 'logged_out'): void {
    const raw = String(numberOrSessionId || '').trim();
    if (!raw) return;
    const cleaned = normalizePhone(raw);
    const list = this.listPairedUsers();
    let changed = false;

    const nextList = list.map((u) => {
      const matchesSession = u.sessionId === raw;
      const matchesPhone = Boolean(cleaned) && u.number === cleaned && raw !== 'main';
      if (!matchesSession && !matchesPhone) return u;
      if (u.status === status) return u;
      changed = true;
      return {
        ...u,
        status,
        lastPairedAt: status === 'connected' ? new Date().toISOString() : u.lastPairedAt,
      };
    });

    if (changed) {
      pairedUsersCache = nextList;
      dbSetSync('paired_users', nextList);
    }
  },

  getCombinedActiveUsers(liveSnapshot?: {
    status?: string;
    connectedUser?: { phone?: string; name?: string } | null;
    subSessions?: Array<{
      phone?: string;
      status?: string;
      connectedUser?: { phone?: string; name?: string };
      createdAt?: string;
    }>;
  }): {
    activePaidUsersCount: number;
    activeVipsCount: number;
    totalPairings: number;
    users: Array<{
      number: string;
      name: string;
      tier: VipTier | 'paired';
      online: boolean;
      pairingCount: number;
      lastPairedAt?: string;
    }>;
  } {
    const vips = this.listVips().filter((v) => v.active);
    const pairedUsers = this.listPairedUsers().filter((u) => u.status !== 'logged_out');

    const merged = new Map<
      string,
      {
        number: string;
        name: string;
        tier: VipTier | 'paired';
        online: boolean;
        pairingCount: number;
        lastPairedAt?: string;
      }
    >();

    for (const vip of vips) {
      const clean = normalizePhone(vip.number);
      if (!clean) continue;
      merged.set(clean, {
        number: clean,
        name: vip.name || `VIP ${clean.slice(-4)}`,
        tier: vip.tier,
        online: false,
        pairingCount: vip.pairingCount || 0,
        lastPairedAt: vip.lastPairedAt,
      });
    }

    for (const paired of pairedUsers) {
      const clean = normalizePhone(paired.number);
      if (!clean) continue;
      const existing = merged.get(clean);
      if (existing) {
        merged.set(clean, {
          ...existing,
          name:
            existing.name && !existing.name.startsWith('+')
              ? existing.name
              : paired.name || existing.name,
          online: existing.online || paired.status === 'connected',
          pairingCount: Math.max(existing.pairingCount, paired.pairingCount || 1),
          lastPairedAt: paired.lastPairedAt || existing.lastPairedAt,
        });
      } else {
        merged.set(clean, {
          number: clean,
          name: paired.name || `+${clean}`,
          tier: 'paired',
          online: paired.status === 'connected',
          pairingCount: paired.pairingCount || 1,
          lastPairedAt: paired.lastPairedAt,
        });
      }
    }

    if (liveSnapshot?.status === 'connected' && liveSnapshot.connectedUser?.phone) {
      const clean = normalizePhone(liveSnapshot.connectedUser.phone);
      if (clean) {
        const existing = merged.get(clean);
        merged.set(clean, {
          number: clean,
          name:
            (existing?.name && !existing.name.startsWith('+') ? existing.name : '') ||
            liveSnapshot.connectedUser.name ||
            existing?.name ||
            `+${clean}`,
          tier: existing?.tier || 'paired',
          online: true,
          pairingCount: Math.max(existing?.pairingCount || 0, 1),
          lastPairedAt: existing?.lastPairedAt || new Date().toISOString(),
        });
      }
    }

    for (const sub of liveSnapshot?.subSessions || []) {
      if (sub.status === 'logged_out' || sub.status === 'disconnected') continue;
      const clean = normalizePhone(sub.connectedUser?.phone || sub.phone || '');
      if (!clean) continue;
      if (sub.status !== 'connected' && !merged.has(clean)) continue;
      const existing = merged.get(clean);
      merged.set(clean, {
        number: clean,
        name:
          (existing?.name && !existing.name.startsWith('+') ? existing.name : '') ||
          sub.connectedUser?.name ||
          existing?.name ||
          `+${clean}`,
        tier: existing?.tier || 'paired',
        online: existing?.online || sub.status === 'connected',
        pairingCount: Math.max(existing?.pairingCount || 0, 1),
        lastPairedAt: existing?.lastPairedAt || sub.createdAt,
      });
    }

    const users = Array.from(merged.values()).sort((a, b) => {
      if (a.tier === 'owner' && b.tier !== 'owner') return -1;
      if (b.tier === 'owner' && a.tier !== 'owner') return 1;
      if (a.online !== b.online) return a.online ? -1 : 1;
      return (b.lastPairedAt || '').localeCompare(a.lastPairedAt || '');
    });

    const totalPairings = users.reduce((sum, u) => sum + Math.max(u.pairingCount, 0), 0);

    return {
      activePaidUsersCount: users.length,
      activeVipsCount: vips.length,
      totalPairings,
      users,
    };
  },

  getGroupConfig(groupId: string): GroupConfig {
    const groups = readGroupsMap();
    const found = groups[groupId];
    const cfg = loadConfig();
    if (!found) {
      return {
        groupId,
        antilink: false,
        antilinkMode: 'off',
        antidelete: false,
        antiScam: cfg.antiScamGlobal,
        antiStatusMention: cfg.antiStatusMentionGlobal,
        antiVirus: cfg.antiVirusGlobal,
        antiVirusActivatedBy: '',
        antiAdd: false,
        antiForward: false,
        antiMedia: false,
        antiSticker: false,
        antiBot: false,
        antiPayMsg: false,
        antiAdmin: false,
        antiAdminKick: false,
        antiKickAll: false,
        gcStatusRemove: false,
        gcStatusRemoveMode: 'warn',
        slowModeSeconds: 0,
        mutedUsers: {},
        aiEnabled: false,
        welcome: false,
        welcomeImg: false,
        welcomeMessage: '',
        goodbye: false,
        goodbyeMessage: '',
        knownAdmins: [],
        knownAdminPns: {},
      };
    }
    return {
      ...found,
      antilinkMode: found.antilinkMode || (found.antilink ? 'delete' : 'off'),
      antidelete: Boolean(found.antidelete),
      antiScam: typeof found.antiScam === 'boolean' ? found.antiScam : cfg.antiScamGlobal,
      antiStatusMention:
        typeof found.antiStatusMention === 'boolean'
          ? found.antiStatusMention
          : cfg.antiStatusMentionGlobal,
      antiVirus: typeof found.antiVirus === 'boolean' ? found.antiVirus : cfg.antiVirusGlobal,
      antiVirusActivatedBy:
        typeof found.antiVirusActivatedBy === 'string' ? found.antiVirusActivatedBy : '',
      antiAdd: Boolean(found.antiAdd),
      antiForward: Boolean(found.antiForward),
      antiMedia: Boolean(found.antiMedia),
      antiSticker: Boolean(found.antiSticker),
      antiBot: Boolean(found.antiBot),
      antiPayMsg: Boolean(found.antiPayMsg),
      antiAdmin: Boolean(found.antiAdmin),
      antiAdminKick: Boolean(found.antiAdminKick),
      antiKickAll: Boolean(found.antiKickAll),
      gcStatusRemove: Boolean(found.gcStatusRemove),
      gcStatusRemoveMode: found.gcStatusRemoveMode === 'kick' ? 'kick' : 'warn',
      slowModeSeconds: Math.max(0, Number(found.slowModeSeconds || 0)),
      mutedUsers: found.mutedUsers || {},
      aiEnabled: Boolean(found.aiEnabled),
      welcome: Boolean(found.welcome),
      welcomeImg: Boolean(found.welcomeImg),
      welcomeMessage: typeof found.welcomeMessage === 'string' ? found.welcomeMessage : '',
      goodbye: Boolean(found.goodbye),
      goodbyeMessage: typeof found.goodbyeMessage === 'string' ? found.goodbyeMessage : '',
      knownAdmins: Array.isArray(found.knownAdmins) ? found.knownAdmins : [],
      knownAdminPns:
        found.knownAdminPns && typeof found.knownAdminPns === 'object'
          ? found.knownAdminPns
          : {},
    };
  },

  listGroupConfigs(): GroupConfig[] {
    const cfg = loadConfig();
    return Object.values(readGroupsMap()).map((g) => ({
      ...g,
      antilinkMode: g.antilinkMode || (g.antilink ? 'delete' : 'off'),
      antidelete: Boolean(g.antidelete),
      antiScam: typeof g.antiScam === 'boolean' ? g.antiScam : cfg.antiScamGlobal,
      antiStatusMention:
        typeof g.antiStatusMention === 'boolean'
          ? g.antiStatusMention
          : cfg.antiStatusMentionGlobal,
      antiVirus: typeof g.antiVirus === 'boolean' ? g.antiVirus : cfg.antiVirusGlobal,
      antiVirusActivatedBy:
        typeof g.antiVirusActivatedBy === 'string' ? g.antiVirusActivatedBy : '',
      antiAdd: Boolean(g.antiAdd),
      antiForward: Boolean(g.antiForward),
      antiMedia: Boolean(g.antiMedia),
      antiSticker: Boolean(g.antiSticker),
      antiBot: Boolean(g.antiBot),
      antiPayMsg: Boolean(g.antiPayMsg),
      antiAdmin: Boolean(g.antiAdmin),
      antiAdminKick: Boolean(g.antiAdminKick),
      antiKickAll: Boolean(g.antiKickAll),
      gcStatusRemove: Boolean(g.gcStatusRemove),
      gcStatusRemoveMode: g.gcStatusRemoveMode === 'kick' ? 'kick' : 'warn',
      slowModeSeconds: Math.max(0, Number(g.slowModeSeconds || 0)),
      mutedUsers: g.mutedUsers || {},
      aiEnabled: Boolean(g.aiEnabled),
      welcome: Boolean(g.welcome),
      welcomeImg: Boolean(g.welcomeImg),
      welcomeMessage: typeof g.welcomeMessage === 'string' ? g.welcomeMessage : '',
      goodbye: Boolean(g.goodbye),
      goodbyeMessage: typeof g.goodbyeMessage === 'string' ? g.goodbyeMessage : '',
      knownAdmins: Array.isArray(g.knownAdmins) ? g.knownAdmins : [],
      knownAdminPns:
        g.knownAdminPns && typeof g.knownAdminPns === 'object' ? g.knownAdminPns : {},
    }));
  },

  updateGroupConfig(groupId: string, patch: Partial<Omit<GroupConfig, 'groupId'>>): GroupConfig {
    const groups = { ...readGroupsMap() };
    const current = this.getGroupConfig(groupId);
    const cleanPatch: Partial<Omit<GroupConfig, 'groupId'>> = {};
    if (typeof patch.antilink === 'boolean') cleanPatch.antilink = patch.antilink;
    if (
      patch.antilinkMode === 'off' ||
      patch.antilinkMode === 'delete' ||
      patch.antilinkMode === 'warn' ||
      patch.antilinkMode === 'kick'
    ) {
      cleanPatch.antilinkMode = patch.antilinkMode;
      cleanPatch.antilink = patch.antilinkMode !== 'off';
    } else if (typeof patch.antilink === 'boolean' && patch.antilinkMode === undefined) {
      cleanPatch.antilinkMode = patch.antilink
        ? current.antilinkMode !== 'off'
          ? current.antilinkMode
          : 'delete'
        : 'off';
    }
    if (typeof patch.antidelete === 'boolean') cleanPatch.antidelete = patch.antidelete;
    if (typeof patch.antiScam === 'boolean') cleanPatch.antiScam = patch.antiScam;
    if (typeof patch.antiStatusMention === 'boolean') {
      cleanPatch.antiStatusMention = patch.antiStatusMention;
    }
    if (typeof patch.antiVirus === 'boolean') cleanPatch.antiVirus = patch.antiVirus;
    if (typeof patch.antiVirusActivatedBy === 'string') {
      cleanPatch.antiVirusActivatedBy = patch.antiVirusActivatedBy.trim();
    }
    if (typeof patch.antiAdd === 'boolean') cleanPatch.antiAdd = patch.antiAdd;
    if (typeof patch.antiForward === 'boolean') cleanPatch.antiForward = patch.antiForward;
    if (typeof patch.antiMedia === 'boolean') cleanPatch.antiMedia = patch.antiMedia;
    if (typeof patch.antiSticker === 'boolean') cleanPatch.antiSticker = patch.antiSticker;
    if (typeof patch.antiBot === 'boolean') cleanPatch.antiBot = patch.antiBot;
    if (typeof patch.antiPayMsg === 'boolean') cleanPatch.antiPayMsg = patch.antiPayMsg;
    if (typeof patch.antiAdmin === 'boolean') cleanPatch.antiAdmin = patch.antiAdmin;
    if (typeof patch.antiAdminKick === 'boolean') cleanPatch.antiAdminKick = patch.antiAdminKick;
    if (typeof patch.antiKickAll === 'boolean') cleanPatch.antiKickAll = patch.antiKickAll;
    if (typeof patch.gcStatusRemove === 'boolean') cleanPatch.gcStatusRemove = patch.gcStatusRemove;
    if (patch.gcStatusRemoveMode === 'warn' || patch.gcStatusRemoveMode === 'kick') {
      cleanPatch.gcStatusRemoveMode = patch.gcStatusRemoveMode;
    }
    if (typeof patch.slowModeSeconds === 'number' && Number.isFinite(patch.slowModeSeconds)) {
      cleanPatch.slowModeSeconds = Math.max(0, Math.min(3600, Math.floor(patch.slowModeSeconds)));
    }
    if (patch.mutedUsers && typeof patch.mutedUsers === 'object') {
      cleanPatch.mutedUsers = patch.mutedUsers;
    }
    if (typeof patch.aiEnabled === 'boolean') cleanPatch.aiEnabled = patch.aiEnabled;
    if (typeof patch.welcome === 'boolean') cleanPatch.welcome = patch.welcome;
    if (typeof patch.welcomeImg === 'boolean') cleanPatch.welcomeImg = patch.welcomeImg;
    if (typeof patch.welcomeMessage === 'string') {
      cleanPatch.welcomeMessage = patch.welcomeMessage.trim();
    }
    if (typeof patch.goodbye === 'boolean') cleanPatch.goodbye = patch.goodbye;
    if (typeof patch.goodbyeMessage === 'string') {
      cleanPatch.goodbyeMessage = patch.goodbyeMessage.trim();
    }
    if (patch.warnings && typeof patch.warnings === 'object') cleanPatch.warnings = patch.warnings;
    if (patch.antiScamWarnings && typeof patch.antiScamWarnings === 'object') {
      cleanPatch.antiScamWarnings = patch.antiScamWarnings;
    }
    if (patch.gcStatusWarnings && typeof patch.gcStatusWarnings === 'object') {
      cleanPatch.gcStatusWarnings = patch.gcStatusWarnings;
    }
    if (Array.isArray(patch.knownAdmins)) {
      cleanPatch.knownAdmins = Array.from(
        new Set(patch.knownAdmins.map((v) => String(v || '').trim()).filter(Boolean))
      );
    }
    if (patch.knownAdminPns && typeof patch.knownAdminPns === 'object') {
      const nextMap: Record<string, string> = {};
      for (const [k, v] of Object.entries(patch.knownAdminPns)) {
        const ck = String(k || '').trim();
        const cv = String(v || '').trim();
        if (ck && cv) nextMap[ck] = cv;
      }
      cleanPatch.knownAdminPns = nextMap;
    }

    const updated: GroupConfig = { ...current, ...cleanPatch, groupId };
    groups[groupId] = updated;
    groupsCache = groups;
    dbSetSync('groups', groups);
    return updated;
  },

  resetGroupConfig(groupId: string): GroupConfig {
    const groups = { ...readGroupsMap() };
    const cfg = loadConfig();
    const defaults: GroupConfig = {
      groupId,
      antilink: false,
      antilinkMode: 'off',
      antidelete: false,
      antiScam: cfg.antiScamGlobal,
      antiStatusMention: cfg.antiStatusMentionGlobal,
      antiVirus: cfg.antiVirusGlobal,
      antiVirusActivatedBy: '',
      antiAdd: false,
      antiForward: false,
      antiMedia: false,
      antiSticker: false,
      antiBot: false,
      antiPayMsg: false,
      antiAdmin: false,
      antiAdminKick: false,
      antiKickAll: false,
      gcStatusRemove: false,
      gcStatusRemoveMode: 'warn',
      slowModeSeconds: 0,
      mutedUsers: {},
      aiEnabled: false,
      welcome: false,
      welcomeImg: false,
      welcomeMessage: '',
      goodbye: false,
      goodbyeMessage: '',
      warnings: {},
      antiScamWarnings: {},
      gcStatusWarnings: {},
      knownAdmins: [],
      knownAdminPns: {},
    };
    groups[groupId] = defaults;
    groupsCache = groups;
    dbSetSync('groups', groups);
    return defaults;
  },

  listBannedStickers(): BannedStickerEntry[] {
    if (!bannedStickersCache) {
      bannedStickersCache = dbGetSync<BannedStickerEntry[]>('banned_stickers') || [];
    }
    return [...bannedStickersCache];
  },

  isStickerBanned(sha256: string): boolean {
    if (!sha256) return false;
    return this.listBannedStickers().some((s) => s.sha256 === sha256);
  },

  banSticker(sha256: string, label?: string): BannedStickerEntry {
    const list = this.listBannedStickers().filter((s) => s.sha256 !== sha256);
    const entry: BannedStickerEntry = {
      sha256,
      label: label?.trim() || 'Blocked Sticker',
      addedAt: new Date().toISOString(),
    };
    list.unshift(entry);
    if (list.length > 500) list.length = 500;
    bannedStickersCache = list;
    dbSetSync('banned_stickers', list);
    return entry;
  },

  unbanSticker(sha256: string): boolean {
    const list = this.listBannedStickers();
    const filtered = list.filter((s) => s.sha256 !== sha256);
    if (filtered.length === list.length) return false;
    bannedStickersCache = filtered;
    dbSetSync('banned_stickers', filtered);
    return true;
  },

  logPairingAttempt(entry: Omit<PairingAuditEntry, 'id' | 'timestamp'>): PairingAuditEntry {
    if (!pairingLogsCache) {
      pairingLogsCache = readStoreKey<PairingAuditEntry[]>('pairing_logs', pairingLogsFile, []);
    }
    const created: PairingAuditEntry = {
      ...entry,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
    };
    pairingLogsCache.unshift(created);
    if (pairingLogsCache.length > 150) pairingLogsCache.length = 150;
    dbSetSync('pairing_logs', pairingLogsCache);
    return created;
  },

  getPairingLogs(limit = 30): PairingAuditEntry[] {
    if (!pairingLogsCache) {
      pairingLogsCache = readStoreKey<PairingAuditEntry[]>('pairing_logs', pairingLogsFile, []);
    }
    return pairingLogsCache.slice(0, limit);
  },

  registerProtectedPost(
    msgId: string,
    chatId: string,
    text: string,
    repostCount = 0,
    paymsg?: ProtectedPayMsgPayload
  ): void {
    if (!msgId || !chatId || !text) return;
    if (!protectedPostsCache) {
      protectedPostsCache = dbGetSync<Record<string, ProtectedPostEntry>>('protected_posts') || {};
    }
    protectedPostsCache[`${chatId}:${msgId}`] = {
      msgId,
      chatId,
      text,
      repostCount,
      createdAt: Date.now(),
      ...(paymsg ? { paymsg } : {}),
    };
    const keys = Object.keys(protectedPostsCache);
    if (keys.length > 2000) {
      keys
        .sort((a, b) => protectedPostsCache![a].createdAt - protectedPostsCache![b].createdAt)
        .slice(0, keys.length - 2000)
        .forEach((k) => {
          delete protectedPostsCache![k];
        });
    }
    dbSetSync('protected_posts', protectedPostsCache);
  },

  consumeProtectedPost(chatId: string, msgId: string): ProtectedPostEntry | null {
    if (!msgId || !chatId) return null;
    if (!protectedPostsCache) {
      protectedPostsCache = dbGetSync<Record<string, ProtectedPostEntry>>('protected_posts') || {};
    }
    const key = `${chatId}:${msgId}`;
    const entry = protectedPostsCache[key];
    if (!entry) return null;
    delete protectedPostsCache[key];
    dbSetSync('protected_posts', protectedPostsCache);
    return entry;
  },

  removeProtectedPost(chatId: string, msgId: string): void {
    if (!msgId || !chatId) return;
    if (!protectedPostsCache) {
      protectedPostsCache = dbGetSync<Record<string, ProtectedPostEntry>>('protected_posts') || {};
    }
    const key = `${chatId}:${msgId}`;
    if (protectedPostsCache[key]) {
      delete protectedPostsCache[key];
      dbSetSync('protected_posts', protectedPostsCache);
    }
  },

  setAfkUser(input: { number: string; jid: string; name: string; reason: string }): AfkUserEntry {
    if (!afkUsersCache) {
      afkUsersCache = dbGetSync<Record<string, AfkUserEntry>>('afk_users') || {};
    }
    const cleanNum = normalizePhone(input.number) || input.number;
    const entry: AfkUserEntry = {
      number: cleanNum,
      jid: input.jid,
      name: input.name || `+${cleanNum}`,
      reason: input.reason.trim() || 'Busy right now',
      since: Date.now(),
    };
    afkUsersCache[cleanNum] = entry;
    dbSetSync('afk_users', afkUsersCache);
    return entry;
  },

  clearAfkUser(numberOrJid: string): AfkUserEntry | null {
    if (!afkUsersCache) {
      afkUsersCache = dbGetSync<Record<string, AfkUserEntry>>('afk_users') || {};
    }
    const clean = normalizePhone(numberOrJid) || numberOrJid.split('@')[0].split(':')[0];
    const existing = afkUsersCache[clean] || null;
    if (!existing) {
      const byJid = Object.values(afkUsersCache).find((a) => a.jid === numberOrJid);
      if (!byJid) return null;
      delete afkUsersCache[byJid.number];
      dbSetSync('afk_users', afkUsersCache);
      return byJid;
    }
    delete afkUsersCache[clean];
    dbSetSync('afk_users', afkUsersCache);
    return existing;
  },

  findAfkUser(candidates: string[]): AfkUserEntry | null {
    if (!afkUsersCache) {
      afkUsersCache = dbGetSync<Record<string, AfkUserEntry>>('afk_users') || {};
    }
    for (const raw of candidates) {
      if (!raw) continue;
      const clean = normalizePhone(raw.split('@')[0].split(':')[0]);
      if (clean && afkUsersCache[clean]) return afkUsersCache[clean];
      const byJid = Object.values(afkUsersCache).find((a) => a.jid === raw);
      if (byJid) return byJid;
    }
    return null;
  },

  listBannedUsers(): BannedUserEntry[] {
    if (!bannedUsersCache) {
      const fromDb = dbGetSync<BannedUserEntry[]>('banned_users') || [];
      bannedUsersCache = Array.isArray(fromDb) ? fromDb : [];
    }
    return [...bannedUsersCache];
  },

  isUserBanned(candidates: string[]): BannedUserEntry | null {
    const list = this.listBannedUsers();
    if (list.length === 0) return null;
    for (const raw of candidates) {
      if (!raw) continue;
      const bare = raw.split('@')[0].split(':')[0];
      const clean = normalizePhone(bare);
      const hit = list.find(
        (b) =>
          (clean && b.number === clean) ||
          b.number === bare ||
          b.jid === raw ||
          b.jid.split('@')[0].split(':')[0] === bare
      );
      if (hit) return hit;
    }
    return null;
  },

  banUser(input: {
    number: string;
    jid?: string;
    reason?: string;
    bannedBy?: string;
  }): BannedUserEntry {
    const bare = String(input.number || input.jid || '').split('@')[0].split(':')[0];
    const cleanNum = normalizePhone(bare) || bare;
    const jid = input.jid || (cleanNum ? `${cleanNum}@s.whatsapp.net` : bare);
    const list = this.listBannedUsers().filter(
      (b) => b.number !== cleanNum && b.jid !== jid
    );
    const entry: BannedUserEntry = {
      number: cleanNum,
      jid,
      reason: input.reason?.trim() || undefined,
      bannedBy: input.bannedBy?.trim() || undefined,
      bannedAt: new Date().toISOString(),
    };
    list.unshift(entry);
    if (list.length > 1000) list.length = 1000;
    bannedUsersCache = list;
    dbSetSync('banned_users', list);
    return entry;
  },

  unbanUser(candidates: string[]): BannedUserEntry | null {
    const match = this.isUserBanned(candidates);
    if (!match) return null;
    const list = this.listBannedUsers().filter(
      (b) => b.number !== match.number && b.jid !== match.jid
    );
    bannedUsersCache = list;
    dbSetSync('banned_users', list);
    return match;
  },

  getCommandTimings(): Record<string, CommandTimingRule> {
    if (!commandTimingsCache) {
      const fromDb = dbGetSync<Record<string, CommandTimingRule>>('command_timings') || {};
      const cleaned: Record<string, CommandTimingRule> = {};
      let mutated = false;
      if (fromDb && typeof fromDb === 'object') {
        for (const [k, rule] of Object.entries(fromDb)) {
          const rawDelay = Math.floor(Number(rule?.delaySeconds || 0));
          const clampedDelay = Math.max(0, Math.min(6, Number.isFinite(rawDelay) ? rawDelay : 0));
          const rawDel = Math.floor(Number(rule?.deleteAfterSeconds || 0));
          const clampedDel = Math.max(0, Math.min(86400, Number.isFinite(rawDel) ? rawDel : 0));
          if (clampedDelay !== rawDelay) mutated = true;
          if (clampedDelay > 0 || clampedDel > 0) {
            cleaned[k] = { delaySeconds: clampedDelay, deleteAfterSeconds: clampedDel };
          }
        }
      }
      commandTimingsCache = cleaned;
      if (mutated) {
        dbSetSync('command_timings', cleaned);
      }
    }
    return { ...commandTimingsCache };
  },

  getCommandTiming(commandName: string): CommandTimingRule {
    const key = String(commandName || '').trim().toLowerCase();
    if (!key) return { delaySeconds: 0, deleteAfterSeconds: 0 };
    const map = this.getCommandTimings();
    const rule = map[key];
    return {
      delaySeconds: Math.max(0, Math.min(6, Math.floor(Number(rule?.delaySeconds || 0)))),
      deleteAfterSeconds: Math.max(
        0,
        Math.min(86400, Math.floor(Number(rule?.deleteAfterSeconds || 0)))
      ),
    };
  },

  setCommandTiming(
    commandName: string,
    patch: Partial<CommandTimingRule>
  ): CommandTimingRule {
    const key = String(commandName || '').trim().toLowerCase();
    const map = this.getCommandTimings();
    const current = this.getCommandTiming(key);
    const delaySeconds =
      typeof patch.delaySeconds === 'number' && Number.isFinite(patch.delaySeconds)
        ? Math.max(0, Math.min(6, Math.floor(patch.delaySeconds)))
        : current.delaySeconds;
    const deleteAfterSeconds =
      typeof patch.deleteAfterSeconds === 'number' && Number.isFinite(patch.deleteAfterSeconds)
        ? Math.max(0, Math.min(86400, Math.floor(patch.deleteAfterSeconds)))
        : current.deleteAfterSeconds;
    const next: CommandTimingRule = { delaySeconds, deleteAfterSeconds };
    if (key) {
      if (next.delaySeconds === 0 && next.deleteAfterSeconds === 0) {
        delete map[key];
      } else {
        map[key] = next;
      }
      commandTimingsCache = map;
      dbSetSync('command_timings', map);
    }
    return next;
  },

  setBulkCommandTimings(
    commandNames: string[],
    patch: Partial<CommandTimingRule>
  ): Record<string, CommandTimingRule> {
    const map = this.getCommandTimings();
    for (const raw of commandNames) {
      const key = String(raw || '').trim().toLowerCase();
      if (!key) continue;
      const current = map[key] || { delaySeconds: 0, deleteAfterSeconds: 0 };
      const delaySeconds =
        typeof patch.delaySeconds === 'number' && Number.isFinite(patch.delaySeconds)
          ? Math.max(0, Math.min(6, Math.floor(patch.delaySeconds)))
          : Math.max(0, Math.min(6, Math.floor(Number(current.delaySeconds || 0))));
      const deleteAfterSeconds =
        typeof patch.deleteAfterSeconds === 'number' && Number.isFinite(patch.deleteAfterSeconds)
          ? Math.max(0, Math.min(86400, Math.floor(patch.deleteAfterSeconds)))
          : Math.max(0, Math.min(86400, Math.floor(Number(current.deleteAfterSeconds || 0))));

      if (delaySeconds === 0 && deleteAfterSeconds === 0) {
        delete map[key];
      } else {
        map[key] = { delaySeconds, deleteAfterSeconds };
      }
    }
    commandTimingsCache = map;
    dbSetSync('command_timings', map);
    return { ...map };
  },

  getVoiceChangerConfig(): VoiceChangerConfig {
    if (!voiceChangerCache) {
      const stored = dbGetSync<Partial<VoiceChangerConfig>>('voice_changer');
      const normalizedChats: Record<string, VoiceChangerChatSetting> = {};
      if (stored?.enabledChats && typeof stored.enabledChats === 'object') {
        for (const [k, v] of Object.entries(stored.enabledChats)) {
          const normKey = normalizeBareJid(k) || k.trim();
          if (!normKey || !v || typeof v !== 'object') continue;
          normalizedChats[normKey] = {
            enabled: Boolean(v.enabled),
            preset: typeof v.preset === 'string' && v.preset.trim() ? normalizeVoicePresetOrId(v.preset) : undefined,
            enabledBy: typeof v.enabledBy === 'string' ? v.enabledBy : undefined,
            updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : new Date().toISOString(),
          };
        }
      }
      voiceChangerCache = {
        enabledChats: normalizedChats,
        globalAutoFromMe: Boolean(stored?.globalAutoFromMe),
        defaultPreset:
          typeof stored?.defaultPreset === 'string' && stored.defaultPreset.trim()
            ? normalizeVoicePresetOrId(stored.defaultPreset)
            : 'default',
        triggerKeyword:
          typeof stored?.triggerKeyword === 'string' && stored.triggerKeyword.trim()
            ? stored.triggerKeyword.trim().toLowerCase()
            : 'voicechg',
      };
    }
    return {
      ...voiceChangerCache,
      enabledChats: { ...voiceChangerCache.enabledChats },
    };
  },

  updateVoiceChangerConfig(
    patch: Partial<Pick<VoiceChangerConfig, 'globalAutoFromMe' | 'defaultPreset' | 'triggerKeyword'>>
  ): VoiceChangerConfig {
    const current = this.getVoiceChangerConfig();
    const next: VoiceChangerConfig = {
      enabledChats: { ...current.enabledChats },
      globalAutoFromMe:
        typeof patch.globalAutoFromMe === 'boolean'
          ? patch.globalAutoFromMe
          : current.globalAutoFromMe,
      defaultPreset:
        typeof patch.defaultPreset === 'string' && patch.defaultPreset.trim()
          ? normalizeVoicePresetOrId(patch.defaultPreset)
          : current.defaultPreset,
      triggerKeyword:
        typeof patch.triggerKeyword === 'string' && patch.triggerKeyword.trim()
          ? patch.triggerKeyword.trim().toLowerCase()
          : current.triggerKeyword,
    };
    voiceChangerCache = next;
    dbSetSync('voice_changer', next);
    return { ...next, enabledChats: { ...next.enabledChats } };
  },

  setVoiceChangerChat(
    chatId: string,
    patch: { enabled: boolean; preset?: string; enabledBy?: string }
  ): VoiceChangerConfig {
    return this.setVoiceChangerChats([chatId], patch);
  },

  setVoiceChangerChats(
    chatIds: string[],
    patch: { enabled: boolean; preset?: string; enabledBy?: string }
  ): VoiceChangerConfig {
    const current = this.getVoiceChangerConfig();
    const nextChats = { ...current.enabledChats };
    const cleanKeys = Array.from(
      new Set(
        chatIds
          .map((id) => normalizeBareJid(id) || String(id || '').trim())
          .filter(Boolean)
      )
    );
    for (const key of cleanKeys) {
      if (!patch.enabled) {
        delete nextChats[key];
      } else {
        nextChats[key] = {
          enabled: true,
          preset: patch.preset?.trim()
            ? normalizeVoicePresetOrId(patch.preset)
            : current.enabledChats[key]?.preset,
          enabledBy: patch.enabledBy || current.enabledChats[key]?.enabledBy,
          updatedAt: new Date().toISOString(),
        };
      }
    }
    const next: VoiceChangerConfig = {
      ...current,
      enabledChats: nextChats,
    };
    voiceChangerCache = next;
    dbSetSync('voice_changer', next);
    return { ...next, enabledChats: { ...next.enabledChats } };
  },

  getVoiceChangerChatStatus(chatCandidates: string[]): {
    chatEnabled: boolean;
    globalAutoFromMe: boolean;
    effectivePreset: string;
    triggerKeyword: string;
  } {
    const cfg = this.getVoiceChangerConfig();
    let matchedSetting: VoiceChangerChatSetting | undefined;
    for (const candidate of chatCandidates) {
      if (!candidate) continue;
      const bare = normalizeBareJid(candidate) || candidate.trim();
      if (cfg.enabledChats[bare]?.enabled) {
        matchedSetting = cfg.enabledChats[bare];
        break;
      }
      if (cfg.enabledChats[candidate]?.enabled) {
        matchedSetting = cfg.enabledChats[candidate];
        break;
      }
    }
    return {
      chatEnabled: Boolean(matchedSetting?.enabled),
      globalAutoFromMe: cfg.globalAutoFromMe,
      effectivePreset: matchedSetting?.preset || cfg.defaultPreset || 'aria',
      triggerKeyword: cfg.triggerKeyword || 'voicechg',
    };
  },

  getRuntimeApiKeys(): RuntimeApiKeysConfig {
    if (!runtimeApiKeysCache) {
      const stored = dbGetSync<RuntimeApiKeysConfig>('api_keys');
      const rawVoiceId =
        typeof stored?.elevenLabsVoiceId === 'string' && stored.elevenLabsVoiceId.trim()
          ? stored.elevenLabsVoiceId.trim()
          : undefined;
      const shouldMigrateLegacyVoice =
        !stored?.migratedToHo2Voice && rawVoiceId === 'JGFeNeKX2sDSABCaHyv9';
      runtimeApiKeysCache = {
        elevenLabsApiKey:
          typeof stored?.elevenLabsApiKey === 'string' && stored.elevenLabsApiKey.trim()
            ? stored.elevenLabsApiKey.trim()
            : undefined,
        geminiApiKey:
          typeof stored?.geminiApiKey === 'string' && stored.geminiApiKey.trim()
            ? stored.geminiApiKey.trim()
            : undefined,
        elevenLabsVoiceId: shouldMigrateLegacyVoice ? 'hO2yZ8lxM3axUxL8OeKX' : rawVoiceId,
        migratedToHo2Voice: stored?.migratedToHo2Voice || shouldMigrateLegacyVoice ? true : undefined,
        updatedAt: typeof stored?.updatedAt === 'string' ? stored.updatedAt : undefined,
      };
      if (shouldMigrateLegacyVoice) {
        dbSetSync('api_keys', runtimeApiKeysCache);
      }
      syncRuntimeApiKeysToProcessEnv(runtimeApiKeysCache);
    }
    return { ...runtimeApiKeysCache };
  },

  setRuntimeApiKeys(patch: {
    elevenLabsApiKey?: string | null;
    geminiApiKey?: string | null;
    elevenLabsVoiceId?: string | null;
  }): RuntimeApiKeysConfig {
    const current = this.getRuntimeApiKeys();
    const next: RuntimeApiKeysConfig = {
      ...current,
      migratedToHo2Voice: true,
      updatedAt: new Date().toISOString(),
    };
    if (patch.elevenLabsApiKey !== undefined) {
      const cleanEl = String(patch.elevenLabsApiKey || '').trim().replace(/^['"]|['"]$/g, '');
      if (cleanEl) {
        next.elevenLabsApiKey = cleanEl;
      } else {
        delete next.elevenLabsApiKey;
      }
    }
    if (patch.geminiApiKey !== undefined) {
      const cleanGem = String(patch.geminiApiKey || '').trim().replace(/^['"]|['"]$/g, '');
      if (cleanGem) {
        next.geminiApiKey = cleanGem;
      } else {
        delete next.geminiApiKey;
      }
    }
    if (patch.elevenLabsVoiceId !== undefined) {
      const cleanVoice = String(patch.elevenLabsVoiceId || '').trim().replace(/^['"]|['"]$/g, '');
      if (cleanVoice) {
        next.elevenLabsVoiceId = cleanVoice;
      } else {
        delete next.elevenLabsVoiceId;
      }
    }
    syncRuntimeApiKeysToProcessEnv(next);
    runtimeApiKeysCache = next;
    dbSetSync('api_keys', next);
    return { ...next };
  },

  reloadRuntimeApiKeysFromDb(): RuntimeApiKeysConfig {
    runtimeApiKeysCache = null;
    return this.getRuntimeApiKeys();
  },

  async syncRuntimeApiKeysFromRemote(): Promise<RuntimeApiKeysConfig> {
    await refreshStoreKeysFromRemote(['api_keys', 'settings', 'groups']);
    return this.reloadRuntimeApiKeysFromDb();
  },

  async setRuntimeApiKeysAndPersist(patch: {
    elevenLabsApiKey?: string | null;
    geminiApiKey?: string | null;
    elevenLabsVoiceId?: string | null;
  }): Promise<{
    keys: RuntimeApiKeysConfig;
    persistence: Awaited<ReturnType<typeof persistStoreKeyNow>>;
  }> {
    const keys = this.setRuntimeApiKeys(patch);
    const persistence = await persistStoreKeyNow('api_keys', keys);
    this.reloadRuntimeApiKeysFromDb();
    return { keys, persistence };
  },

  listPaidUsers(): { configured: string[]; env: string[]; effective: string[] } {
    const cfg = loadConfig();
    const configured = parsePaidUserEntries(cfg.paidUsers);
    const env = getEnvPaidUsers();
    const effective = getEffectivePaidUsers(cfg);
    return { configured, env, effective };
  },

  addPaidUser(rawEntry: string): {
    added: boolean;
    entry?: string;
    reason?: string;
    paidUsers: string[];
  } {
    const entry = normalizePaidUserEntry(rawEntry);
    if (!entry) {
      return {
        added: false,
        reason: 'Enter a valid WhatsApp phone number (8-15 digits) or JID (@s.whatsapp.net / @lid).',
        paidUsers: this.listPaidUsers().configured,
      };
    }
    const current = this.listPaidUsers().configured;
    const exists = current.some((existing) => existing.toLowerCase() === entry.toLowerCase());
    if (exists) {
      return { added: true, entry, paidUsers: current };
    }
    const updated = saveConfig({ paidUsers: [...current, entry] });
    return { added: true, entry, paidUsers: updated.paidUsers };
  },

  removePaidUser(rawEntry: string): {
    removed: boolean;
    reason?: string;
    paidUsers: string[];
  } {
    const current = this.listPaidUsers().configured;
    const rawTrimmed = String(rawEntry || '').trim().toLowerCase();
    const normEntry = normalizePaidUserEntry(rawEntry).toLowerCase();
    const normPhone = normalizePhone(rawEntry);

    const filtered = current.filter((item) => {
      const lower = item.toLowerCase();
      if (lower === rawTrimmed || (normEntry && lower === normEntry)) return false;
      if (normPhone && !item.includes('@') && normalizePhone(item) === normPhone) return false;
      if (normPhone && lower.endsWith('@s.whatsapp.net') && normalizePhone(jidUserPart(lower)) === normPhone) {
        return false;
      }
      return true;
    });

    if (filtered.length === current.length) {
      return {
        removed: false,
        reason: 'Entry not found in configured Paid / Authorized users list.',
        paidUsers: current,
      };
    }

    const updated = saveConfig({ paidUsers: filtered });
    return { removed: true, paidUsers: updated.paidUsers };
  },

  setPaidUsers(entries: string | string[]): string[] {
    const parsed = parsePaidUserEntries(entries);
    const updated = saveConfig({ paidUsers: parsed });
    return updated.paidUsers;
  },

  isPaidAuthorized(candidates: string[], numbers: string[] = []): boolean {
    const effective = getEffectivePaidUsers();
    if (effective.length === 0) return false;

    const allowedPhones = new Set<string>();
    const allowedJids = new Set<string>();

    for (const entry of effective) {
      if (entry.includes('@')) {
        const bare = normalizeBareJid(entry).toLowerCase();
        if (bare) allowedJids.add(bare);
        if (bare.endsWith('@s.whatsapp.net')) {
          const phone = normalizePhone(jidUserPart(bare));
          if (phone) allowedPhones.add(phone);
        }
      } else {
        const phone = normalizePhone(entry);
        if (phone) {
          allowedPhones.add(phone);
          allowedJids.add(`${phone}@s.whatsapp.net`);
        }
      }
    }

    for (const num of numbers) {
      const clean = normalizePhone(num);
      if (clean && allowedPhones.has(clean)) return true;
    }

    for (const raw of candidates) {
      if (!raw) continue;
      const bare = normalizeBareJid(raw).toLowerCase();
      if (!bare) continue;
      if (allowedJids.has(bare)) return true;
      if (bare.endsWith('@s.whatsapp.net')) {
        const clean = normalizePhone(jidUserPart(bare));
        if (clean && allowedPhones.has(clean)) return true;
      }
    }

    return false;
  },
};

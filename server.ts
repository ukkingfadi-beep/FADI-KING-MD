import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import express from 'express';
import JSZip from 'jszip';
import {
  getEffectivePaidUsers,
  isValidPhone,
  loadConfig,
  normalizeJarvisOutputMode,
  normalizePhone,
  parsePaidUserEntries,
  saveConfig,
  saveConfigAndPersist,
} from './config/bot.config.ts';
import { findCommand, getAllCommands } from './commands/index.ts';
import {
  applyAlwaysOnlinePresenceAcrossSockets,
  closeAllSocketsGracefully,
  deleteSessionLiveMessage,
  disconnectMainBot,
  downloadSessionChatMedia,
  executeSessionAccountAction,
  executeSessionGroupAction,
  getActivePromoBroadcastSessions,
  getBotSnapshot,
  getLiveControlOverview,
  getLiveStatusMedia,
  getPreferredActiveSocket,
  getPromoBroadcastState,
  getSessionChatHistory,
  getSessionChatsOverview,
  getSessionGroupDetail,
  initializeSavedSessionOnBoot,
  listLiveStatuses,
  postSessionLiveStatus,
  requestVipSubPairingCode,
  resolveNewsletterMetadataFromActiveSockets,
  restartMainBot,
  sendDashboardBroadcast,
  sendSessionLiveMedia,
  sendSessionLiveMessage,
  shareLiveItemToChat,
  startMainBot,
  startPromoBroadcastJob,
  syncAutoJoinsAcrossConnectedSessions,
} from './handlers/connection.ts';
import { syncGroupAdminSnapshot } from './handlers/group.ts';
import { executeConsoleCommand } from './handlers/message.ts';
import {
  createAdminSession,
  extractTokenFromRequest,
  isValidAdminToken,
  requireAdmin,
  revokeAdminToken,
  verifyAdminPassword,
} from './utils/adminAuth.ts';
import { liveStore, type AlertLevel } from './utils/liveStore.ts';
import { anticallStore } from './utils/anticallStore.ts';
import { crashGuardStore } from './utils/crashGuard.ts';
import { closeDatabase, flushDatabaseWrites, getDatabaseStatus, initDatabase } from './utils/db.ts';
import { logger } from './utils/logger.ts';
import { flushMongoAuthWrites } from './utils/mongoAuthState.ts';
import { pairingRateLimiter } from './utils/rateLimiter.ts';
import {
  executeMultiReport,
  reportStore,
  sendTestSmtpEmail,
  type ReportActionType,
} from './utils/reportStore.ts';
import { vipStore, type VipTier } from './utils/vipStore.ts';
import {
  DEFAULT_JARVIS_FEMALE_VOICE_ID,
  getJarvisStatusSummary,
} from './utils/jarvisService.ts';
import { verifyElevenLabsVoiceId } from './utils/voiceChanger.ts';

// Global process crash protection so a single async error never kills the bot
process.on('uncaughtException', (err) => {
  logger.error('process', `Uncaught exception caught: ${err.message}`);
});

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  logger.error('process', `Unhandled rejection caught: ${msg}`);
});

const SOURCE_FILES = [
  'config/bot.config.ts',
  'handlers/connection.ts',
  'handlers/message.ts',
  'handlers/group.ts',
  'commands/types.ts',
  'commands/index.ts',
  'commands/general.ts',
  'commands/vip.ts',
  'commands/group.ts',
  'commands/media.ts',
  'commands/owner.ts',
  'utils/vipStore.ts',
  'utils/rateLimiter.ts',
  'utils/mediaHelper.ts',
  'utils/socialDownloader.ts',
  'utils/logger.ts',
  'utils/jidHelper.ts',
  'utils/adminAuth.ts',
  'utils/liveStore.ts',
  'utils/anticallStore.ts',
  'utils/crashGuard.ts',
  'utils/reportStore.ts',
  'utils/chatHistoryStore.ts',
  'utils/reminderStore.ts',
  'utils/geminiService.ts',
  'utils/jarvisService.ts',
  'utils/aiImageGenerator.ts',
  'utils/voiceChanger.ts',
  'utils/db.ts',
  'utils/mongoAuthState.ts',
  'server.ts',
  '.env.example',
  'package.json',
  'README.md',
];

async function startServer(): Promise<void> {
  const app = express();
  const envPort = Number(process.env.PORT || 0);
  const nginxPort = Number(process.env.NGINX_PORT || 0);
  const defaultAppPort = Number(process.env.DEFAULT_APP_PORT || 3000);
  const hasExplicitProdPort = envPort > 0 && envPort !== nginxPort;
  const isDev =
    process.env.NODE_ENV === 'development' ||
    (process.env.NODE_ENV !== 'production' && !hasExplicitProdPort);
  const port = isDev ? defaultAppPort : hasExplicitProdPort ? envPort : defaultAppPort;

  app.set('trust proxy', true);
  app.use(express.json({ limit: '35mb' }));

  // ============================================================================
  // PUBLIC ENDPOINTS (Pairing System + Live Screen + Bell Alerts + Admin Login)
  // ============================================================================

  app.get('/health', (_req, res) => {
    const snap = getBotSnapshot();
    const activeConnected =
      snap.status === 'connected' || snap.subSessions.some((s) => s.status === 'connected');
    res.json({ ok: true, connected: activeConnected, uptimeSeconds: snap.uptimeSeconds });
  });

  app.get('/api/health', (_req, res) => {
    const snap = getBotSnapshot();
    const activeConnected =
      snap.status === 'connected' || snap.subSessions.some((s) => s.status === 'connected');
    res.json({ ok: true, connected: activeConnected, uptimeSeconds: snap.uptimeSeconds });
  });

  let dbReadyError: Error | null = null;
  let viteInstance: { close: () => Promise<void> } | null = null;

  const dbReadyPromise = initDatabase()
    .then(() => {
      vipStore.reloadRuntimeApiKeysFromDb();
      initializeSavedSessionOnBoot();
    })
    .catch((err) => {
      dbReadyError = err instanceof Error ? err : new Error(String(err));
      logger.error('server', `Database startup initialization failed: ${dbReadyError.message}`);
    });

  let viteMiddleware: express.RequestHandler | null = null;
  if (isDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    viteInstance = vite;
    viteMiddleware = vite.middlewares;
  }

  app.use('/api', async (req, res, next) => {
    if (req.path === '/health') {
      return next();
    }
    await dbReadyPromise;
    if (dbReadyError) {
      return res.status(500).json({ ok: false, error: dbReadyError.message });
    }
    return next();
  });

  app.get('/api/public/state', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const cfg = loadConfig();
    const snap = getBotSnapshot();
    const combined = vipStore.getCombinedActiveUsers(snap);

    res.json({
      bot: {
        status: snap.status === 'qr_ready' || snap.status === 'pairing_ready' || snap.status === 'connecting' ? snap.status : 'idle',
        qrDataUrl: snap.qrDataUrl,
        pairingCode: snap.pairingCode,
        vipOnlyPairing: cfg.vipOnlyPairing,
        prefix: cfg.prefix,
        botName: cfg.botName,
        ownerNumber: cfg.ownerNumber,
        ownerName: cfg.ownerName,
        activePaidUsersCount: combined.activePaidUsersCount,
      },
      portalBanner: liveStore.getPortalBanner(),
      liveScreen: liveStore.getLiveScreen(),
      alerts: liveStore.getAlerts(25),
    });
  });

  app.get('/api/public/commands', (_req, res) => {
    const commands = getAllCommands().map((c) => ({
      name: c.name,
      category: c.category,
      description: c.description,
      usage: c.usage,
      ownerOnly: Boolean(c.paidOnly || c.ownerOnly),
      paidOnly: Boolean(c.paidOnly || c.ownerOnly),
      groupOnly: Boolean(c.groupOnly),
    }));
    res.json({ ok: true, commands });
  });

  app.get('/api/bot/pair-status', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const cleanPhone = normalizePhone(String(req.query?.phone || ''));
    if (!isValidPhone(cleanPhone)) {
      return res.json({ status: 'idle' });
    }
    const snap = getBotSnapshot();
    const sub = snap.subSessions.find((s) => s.phone === cleanPhone);
    if (sub) {
      return res.json({ status: sub.status });
    }
    if (snap.connectedUser?.phone === cleanPhone && snap.status === 'connected') {
      return res.json({ status: 'connected' });
    }
    return res.json({ status: snap.pairingPhone === cleanPhone ? snap.status : 'idle' });
  });

  app.get('/api/public/media/:filename', (req, res) => {
    const safeName = path.basename(req.params.filename || '');
    if (!safeName || safeName.includes('..')) {
      return res.status(400).end();
    }
    const fullPath = path.join(liveStore.getMediaDir(), safeName);
    if (fs.existsSync(fullPath)) {
      return res.sendFile(fullPath);
    }
    const persisted = liveStore.readPersistedMedia(safeName);
    if (persisted) {
      res.setHeader('Content-Type', persisted.mimeType);
      return res.send(persisted.buffer);
    }
    return res.status(404).end();
  });

  app.post('/api/bot/start-qr', async (_req, res) => {
    try {
      await startMainBot();
      res.json({ ok: true, message: 'WhatsApp MD socket initialized for QR pairing.' });
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/bot/pair-code', async (req, res) => {
    try {
      const cfg = loadConfig();
      const rawPhone = String(req.body?.phone || '');
      const accessToken = String(req.body?.token || '');
      const targetMode = req.body?.target === 'main' ? 'main' : 'vip';
      const rawDigits = rawPhone.replace(/[^0-9]/g, '');
      if (/^0[0-9]{7,14}$/.test(rawDigits)) {
        return res.status(400).json({
          ok: false,
          error: 'Include your country code without leading 0 (e.g. 923001234567 instead of 03001234567).',
        });
      }
      if (/^9203[0-9]{9}$/.test(rawDigits)) {
        return res.status(400).json({
          ok: false,
          error: 'Remove the extra 0 after country code 92 (enter 923XXXXXXXXX instead of 9203XXXXXXXXX).',
        });
      }

      const cleanPhone = normalizePhone(rawPhone);

      if (!isValidPhone(cleanPhone)) {
        return res.status(400).json({
          ok: false,
          error: 'Enter a valid WhatsApp phone number with country code (8-15 digits, e.g. 923169760375).',
        });
      }

      const clientIp = req.ip || 'local';
      const ipRate = pairingRateLimiter.check(
        `ip:${clientIp}`,
        Math.max(300, cfg.maxPairAttempts * 50),
        cfg.pairWindowMinutes
      );
      if (!ipRate.allowed) {
        vipStore.logPairingAttempt({
          number: cleanPhone,
          status: 'rate_limited',
          reason: `IP burst limit reached. Cooldown ${ipRate.retryAfterSeconds}s`,
          source: 'dashboard',
        });
        logger.security('safetyGuard', `Blocked IP pairing flood from ${clientIp} (${ipRate.retryAfterSeconds}s cooldown)`);
        return res.status(429).json({
          ok: false,
          code: 'RATE_LIMITED',
          retryAfterSeconds: ipRate.retryAfterSeconds,
          error: `Too many pairing requests. Cooldown active for ${ipRate.retryAfterSeconds}s.`,
        });
      }

      // Check VIP authorization before consuming the phone's 60s pairing cooldown
      const auth = vipStore.isAuthorizedForPairing(cleanPhone, accessToken);
      if (!auth.authorized) {
        const unauthRate = pairingRateLimiter.check(
          `unauth:${clientIp}:${cleanPhone}`,
          5,
          cfg.pairWindowMinutes
        );
        if (!unauthRate.allowed) {
          vipStore.logPairingAttempt({
            number: cleanPhone,
            status: 'rate_limited',
            reason: `Unauthorized retry limit reached. Cooldown ${unauthRate.retryAfterSeconds}s`,
            source: 'dashboard',
          });
          return res.status(429).json({
            ok: false,
            code: 'RATE_LIMITED',
            retryAfterSeconds: unauthRate.retryAfterSeconds,
            error: `Too many unauthorized attempts for +${cleanPhone}. Wait ${unauthRate.retryAfterSeconds}s.`,
          });
        }

        vipStore.logPairingAttempt({
          number: cleanPhone,
          status: 'denied',
          reason: auth.reason,
          source: 'dashboard',
        });
        logger.security('vipGate', `Denied unauthorized pairing attempt for +${cleanPhone}`);
        return res.status(403).json({
          ok: false,
          code: 'VIP_REQUIRED',
          error: auth.reason,
        });
      }

      const pairCooldown = pairingRateLimiter.checkCooldown(
        `pair-cd:${cleanPhone}`,
        cfg.pairCooldownSeconds
      );
      if (!pairCooldown.allowed) {
        vipStore.logPairingAttempt({
          number: cleanPhone,
          status: 'rate_limited',
          reason: `Pairing cooldown active (${pairCooldown.retryAfterSeconds}s remaining)`,
          source: 'dashboard',
        });
        logger.warn(
          'safetyGuard',
          `Pairing cooldown enforced for +${cleanPhone} (${pairCooldown.retryAfterSeconds}s remaining)`
        );
        return res.status(429).json({
          ok: false,
          code: 'PAIR_COOLDOWN',
          retryAfterSeconds: pairCooldown.retryAfterSeconds,
          error: `Cooldown active for +${cleanPhone}. Wait ${pairCooldown.retryAfterSeconds}s before requesting another code.`,
        });
      }

      const phoneRate = pairingRateLimiter.check(
        `phone:${cleanPhone}`,
        cfg.maxPairAttempts,
        cfg.pairWindowMinutes
      );
      if (!phoneRate.allowed) {
        vipStore.logPairingAttempt({
          number: cleanPhone,
          status: 'rate_limited',
          reason: `Phone window limit reached. Cooldown ${phoneRate.retryAfterSeconds}s`,
          source: 'dashboard',
        });
        logger.security('safetyGuard', `Blocked pairing flood for +${cleanPhone} (${phoneRate.retryAfterSeconds}s cooldown)`);
        return res.status(429).json({
          ok: false,
          code: 'RATE_LIMITED',
          retryAfterSeconds: phoneRate.retryAfterSeconds,
          error: `Too many pairing requests for +${cleanPhone}. Cooldown active for ${phoneRate.retryAfterSeconds}s.`,
        });
      }

      if (phoneRate.remaining <= 1) {
        logger.warn(
          'safetyGuard',
          `Pairing threshold warning: +${cleanPhone} has ${phoneRate.remaining} attempt(s) remaining in ${cfg.pairWindowMinutes}m window.`
        );
      }

      if (targetMode === 'main') {
        await startMainBot({ pairingPhone: cleanPhone });
        for (let i = 0; i < 45; i += 1) {
          const snap = getBotSnapshot();
          if (snap.pairingCode) {
            return res.json({
              ok: true,
              pairingCode: snap.pairingCode,
              phone: cleanPhone,
              tier: auth.vip?.tier || 'vip',
              reason: auth.reason,
              remainingAttempts: phoneRate.remaining,
            });
          }
          if (snap.lastError) {
            pairingRateLimiter.reset(`pair-cd:${cleanPhone}`);
            return res.status(502).json({ ok: false, error: snap.lastError });
          }
          await new Promise((r) => setTimeout(r, 300));
        }
        return res.status(202).json({
          ok: true,
          pending: true,
          message: 'Socket connecting. Check live status panel for the 8-digit pairing code.',
        });
      }

      const result = await requestVipSubPairingCode(cleanPhone, 'dashboard');
      if (!result.success || !result.code) {
        pairingRateLimiter.reset(`pair-cd:${cleanPhone}`);
        return res.status(502).json({
          ok: false,
          error: result.error || 'WhatsApp did not return a pairing code.',
        });
      }

      return res.json({
        ok: true,
        pairingCode: result.code,
        sessionId: result.sessionId,
        phone: cleanPhone,
        tier: auth.vip?.tier || 'vip',
        reason: auth.reason,
        remainingAttempts: phoneRate.remaining,
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // Admin Authentication
  app.post('/api/admin/login', (req, res) => {
    const password = String(req.body?.password || '').trim();
    if (!password) {
      return res.status(400).json({ ok: false, error: 'Admin password is required.' });
    }
    if (!verifyAdminPassword(password)) {
      const forwardedFor = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      const clientIp = forwardedFor || req.ip || 'unknown';
      logger.warn('adminAuth', `Incorrect admin password submitted from ${clientIp}`);
      return res.status(401).json({ ok: false, error: 'Incorrect admin password.' });
    }
    const session = createAdminSession();
    logger.info('adminAuth', 'Admin panel unlocked.');
    return res.json({ ok: true, token: session.token, expiresAt: session.expiresAt });
  });

  app.post('/api/admin/logout', (req, res) => {
    revokeAdminToken(extractTokenFromRequest(req));
    res.json({ ok: true });
  });

  app.get('/api/admin/session', (req, res) => {
    const valid = isValidAdminToken(extractTokenFromRequest(req));
    res.json({ authenticated: valid });
  });

  // ============================================================================
  // PROTECTED ADMIN PANEL ENDPOINTS (Require Valid Admin Session Token)
  // ============================================================================

  const stripKeyQuotes = (value: unknown): string => {
    const trimmed = String(value ?? '').trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1).trim();
    }
    return trimmed;
  };

  const buildAdminAiSettingsPayload = () => {
    const cfg = loadConfig();
    const summary = getJarvisStatusSummary();
    const dbStatus = getDatabaseStatus();
    const runtimeKeys = vipStore.getRuntimeApiKeys();
    const groupActivations = vipStore.listGroupConfigs().map((g) => ({
      groupId: g.groupId,
      aiEnabled: Boolean(g.aiEnabled),
    }));
    return {
      geminiConfigured: summary.geminiReady,
      geminiPreview: summary.geminiPreview,
      geminiSource: summary.geminiSource,
      elevenLabsConfigured: summary.elevenLabsReady,
      elevenLabsPreview: summary.elevenLabsPreview,
      elevenLabsSource: summary.elevenLabsSource,
      elevenLabsVoiceId: summary.voiceId || DEFAULT_JARVIS_FEMALE_VOICE_ID,
      voiceIdSource: summary.voiceIdSource,
      voiceDiagnostic: summary.voiceDiagnostic,
      jarvisOutputMode: cfg.jarvisOutputMode || 'both',
      ibAssistantEnabled: Boolean(cfg.ibAssistantEnabled),
      jarvisEnabled: Boolean(cfg.jarvisEnabled),
      aiEnabled: Boolean(cfg.aiEnabled),
      groupActivations,
      dbEngine: dbStatus.engine,
      persistentVolumeMounted: dbStatus.persistentVolumeMounted,
      mongoConfigured: dbStatus.mongoConfigured,
      mongoReady: dbStatus.mongoReady,
      mongoDbName: dbStatus.mongoDbName,
      railwayApiConfigured: Boolean(
        process.env.RAILWAY_API_TOKEN &&
          process.env.RAILWAY_PROJECT_ID &&
          process.env.RAILWAY_ENVIRONMENT_ID &&
          process.env.RAILWAY_SERVICE_ID
      ),
      updatedAt: runtimeKeys.updatedAt || null,
    };
  };

  const syncVariablesToRailway = async (
    variables: Record<string, string>
  ): Promise<{ synced: boolean; message?: string }> => {
    const token = process.env.RAILWAY_API_TOKEN?.trim();
    const projectId = process.env.RAILWAY_PROJECT_ID?.trim();
    const environmentId = process.env.RAILWAY_ENVIRONMENT_ID?.trim();
    const serviceId = process.env.RAILWAY_SERVICE_ID?.trim();
    const keys = Object.keys(variables);
    if (!token || !projectId || !environmentId || !serviceId || keys.length === 0) {
      return { synced: false };
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      const response = await fetch('https://backboard.railway.com/graphql/v2', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          query:
            'mutation VariableCollectionUpsert($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }',
          variables: {
            input: {
              projectId,
              environmentId,
              serviceId,
              variables,
              skipDeploys: true,
            },
          },
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!response.ok) {
        return { synced: false, message: `Railway API returned HTTP ${response.status}` };
      }
      const payload = (await response.json()) as { errors?: Array<{ message?: string }> };
      if (Array.isArray(payload.errors) && payload.errors.length > 0) {
        return {
          synced: false,
          message: payload.errors[0]?.message || 'Railway variable sync rejected.',
        };
      }
      return { synced: true, message: 'Synced to Railway environment variables.' };
    } catch (err) {
      return {
        synced: false,
        message: err instanceof Error ? err.message : 'Railway sync unavailable.',
      };
    }
  };

  app.get('/api/bot/status', requireAdmin, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const cfg = loadConfig();
    const snapshot = getBotSnapshot();
    const combined = vipStore.getCombinedActiveUsers(snapshot);
    const botOnline =
      snapshot.status === 'connected' ||
      snapshot.subSessions.some((s) => s.status === 'connected');

    res.json({
      bot: snapshot,
      config: {
        botName: cfg.botName,
        ownerNumber: cfg.ownerNumber,
        ownerName: cfg.ownerName,
        prefix: cfg.prefix,
        mode: cfg.mode,
        vipOnlyPairing: cfg.vipOnlyPairing,
        maxPairAttempts: cfg.maxPairAttempts,
        pairWindowMinutes: cfg.pairWindowMinutes,
        pairCooldownSeconds: cfg.pairCooldownSeconds,
        cmdCooldownSeconds: cfg.cmdCooldownSeconds,
        groupCmdCooldownSeconds: cfg.groupCmdCooldownSeconds,
        tagCooldownSeconds: cfg.tagCooldownSeconds,
        tagMaxPerHour: cfg.tagMaxPerHour,
        autoReadMessages: cfg.autoReadMessages,
        autoStatusSeen: cfg.autoStatusSeen,
        autoTyping: cfg.autoTyping,
        autoRecording: cfg.autoRecording,
        broadcastDelayMs: cfg.broadcastDelayMs,
        broadcastDelayMinMs: cfg.broadcastDelayMinMs,
        broadcastDelayMaxMs: cfg.broadcastDelayMaxMs,
        maxBroadcastTargets: cfg.maxBroadcastTargets,
        maxReconnectAttempts: cfg.maxReconnectAttempts,
        humanDelayEnabled: cfg.humanDelayEnabled,
        humanDelayMinMs: cfg.humanDelayMinMs,
        humanDelayMaxMs: cfg.humanDelayMaxMs,
        autoJoinGroupInvite: cfg.autoJoinGroupInvite,
        autoJoinChannelInvite: cfg.autoJoinChannelInvite,
        sendConnectSelfMessage: cfg.sendConnectSelfMessage,
        anticallGlobal: cfg.anticallGlobal,
        antiScamGlobal: cfg.antiScamGlobal,
        antiScamBlockAllStickers: cfg.antiScamBlockAllStickers,
        antiStatusMentionGlobal: cfg.antiStatusMentionGlobal,
        antiVirusGlobal: cfg.antiVirusGlobal,
        autoForwardIbToOpenGcs: cfg.autoForwardIbToOpenGcs,
        autoReact: cfg.autoReact,
        aiEnabled: cfg.aiEnabled,
        ibAssistantEnabled: cfg.ibAssistantEnabled,
        jarvisEnabled: cfg.jarvisEnabled,
        jarvisOutputMode: cfg.jarvisOutputMode || 'both',
        alwaysOnline: cfg.alwaysOnline,
        stickerPack: cfg.stickerPack,
        stickerAuthor: cfg.stickerAuthor,
        menuImageUrl: cfg.menuImageUrl,
        menuChannelJid: cfg.menuChannelJid,
        menuChannelName: cfg.menuChannelName,
        menuChannelUrl: cfg.menuChannelUrl,
        botPortalUrl: cfg.botPortalUrl,
        welcomeMessage: cfg.welcomeMessage,
        goodbyeMessage: cfg.goodbyeMessage,
        paidUsers: cfg.paidUsers,
        effectivePaidUsers: getEffectivePaidUsers(cfg),
      },
      aiSettings: buildAdminAiSettingsPayload(),
      database: getDatabaseStatus(),
      stats: {
        serverOnline: true,
        botOnline,
        activeVips: combined.activeVipsCount,
        activePaidUsersCount: combined.activePaidUsersCount,
        paidUsers: combined.users,
        totalPairings: combined.totalPairings,
        commandCount: getAllCommands().length,
        activeBlocks: pairingRateLimiter.getActiveBlocks().length,
      },
      logs: logger.getRecent(40),
      pairingLogs: vipStore.getPairingLogs(25),
      blockedKeys: pairingRateLimiter.getActiveBlocks(),
    });
  });

  app.get('/api/admin/ai-settings', requireAdmin, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    return res.json({
      ok: true,
      aiSettings: buildAdminAiSettingsPayload(),
    });
  });

  app.post('/api/admin/ai-settings', requireAdmin, async (req, res) => {
    const body = req.body || {};
    const prevCfg = loadConfig();

    const clearGemini = Boolean(body.clearGeminiApiKey);
    const clearElevenLabs = Boolean(body.clearElevenLabsApiKey);
    const clearVoiceId = Boolean(body.clearElevenLabsVoiceId);

    const rawGemini = typeof body.geminiApiKey === 'string' ? stripKeyQuotes(body.geminiApiKey) : '';
    const rawElevenLabs =
      typeof body.elevenLabsApiKey === 'string' ? stripKeyQuotes(body.elevenLabsApiKey) : '';
    const rawVoiceId =
      typeof body.elevenLabsVoiceId === 'string' ? stripKeyQuotes(body.elevenLabsVoiceId) : '';

    if (!clearGemini && rawGemini) {
      if (rawGemini.length < 12 || /\s/.test(rawGemini)) {
        return res.status(400).json({
          ok: false,
          error: 'GEMINI_API_KEY must be at least 12 characters with no spaces.',
        });
      }
    }
    if (!clearElevenLabs && rawElevenLabs) {
      if (rawElevenLabs.length < 12 || /\s/.test(rawElevenLabs)) {
        return res.status(400).json({
          ok: false,
          error: 'ELEVENLABS_API_KEY must be at least 12 characters with no spaces.',
        });
      }
    }
    if (!clearVoiceId && rawVoiceId) {
      if (!/^[A-Za-z0-9_-]{10,60}$/.test(rawVoiceId)) {
        return res.status(400).json({
          ok: false,
          error:
            'ELEVENLABS_VOICE_ID must be 10–60 alphanumeric, hyphen, or underscore characters.',
        });
      }
    }

    const keyPatch: {
      geminiApiKey?: string | null;
      elevenLabsApiKey?: string | null;
      elevenLabsVoiceId?: string | null;
    } = {};

    if (clearGemini) {
      keyPatch.geminiApiKey = null;
    } else if (rawGemini) {
      keyPatch.geminiApiKey = rawGemini;
    }

    if (clearElevenLabs) {
      keyPatch.elevenLabsApiKey = null;
    } else if (rawElevenLabs) {
      keyPatch.elevenLabsApiKey = rawElevenLabs;
    }

    if (clearVoiceId) {
      keyPatch.elevenLabsVoiceId = null;
    } else if (rawVoiceId) {
      keyPatch.elevenLabsVoiceId = rawVoiceId;
    }

    let keyPersistence: {
      persistedToMongo: boolean;
      persistedToPostgres: boolean;
      mongoConfigured: boolean;
      error?: string;
    } | null = null;

    if (Object.keys(keyPatch).length > 0) {
      const savedKeys = await vipStore.setRuntimeApiKeysAndPersist(keyPatch);
      keyPersistence = savedKeys.persistence;
    } else {
      vipStore.reloadRuntimeApiKeysFromDb();
    }

    const cfgPatch: Partial<ReturnType<typeof loadConfig>> = {};
    if (body.jarvisOutputMode !== undefined) {
      cfgPatch.jarvisOutputMode = normalizeJarvisOutputMode(
        body.jarvisOutputMode,
        prevCfg.jarvisOutputMode
      );
    }
    if (typeof body.ibAssistantEnabled === 'boolean') {
      cfgPatch.ibAssistantEnabled = body.ibAssistantEnabled;
      cfgPatch.aiEnabled = body.ibAssistantEnabled;
    }
    if (typeof body.jarvisEnabled === 'boolean') {
      cfgPatch.jarvisEnabled = body.jarvisEnabled;
    }
    if (typeof body.aiEnabled === 'boolean' && body.ibAssistantEnabled === undefined) {
      cfgPatch.aiEnabled = body.aiEnabled;
      cfgPatch.ibAssistantEnabled = body.aiEnabled;
    }

    let cfgPersistence: {
      persistedToMongo: boolean;
      persistedToPostgres: boolean;
      mongoConfigured: boolean;
      error?: string;
    } | null = null;
    let updatedConfig: ReturnType<typeof loadConfig>;

    if (Object.keys(cfgPatch).length > 0) {
      const savedCfg = await saveConfigAndPersist(cfgPatch);
      updatedConfig = savedCfg.config;
      cfgPersistence = savedCfg.persistence;
    } else {
      updatedConfig = loadConfig();
    }
    await flushDatabaseWrites(1500);

    const dbStatusAfter = getDatabaseStatus();
    const mongoPersisted = Boolean(
      (keyPersistence ? keyPersistence.persistedToMongo : true) &&
        (cfgPersistence ? cfgPersistence.persistedToMongo : true) &&
        (keyPersistence || cfgPersistence) &&
        dbStatusAfter.mongoReady
    );
    const persistenceError = keyPersistence?.error || cfgPersistence?.error;

    const railwayVars: Record<string, string> = {};
    if (keyPatch.geminiApiKey && typeof keyPatch.geminiApiKey === 'string') {
      railwayVars.GEMINI_API_KEY = keyPatch.geminiApiKey;
    }
    if (keyPatch.elevenLabsApiKey && typeof keyPatch.elevenLabsApiKey === 'string') {
      railwayVars.ELEVENLABS_API_KEY = keyPatch.elevenLabsApiKey;
    }
    if (keyPatch.elevenLabsVoiceId && typeof keyPatch.elevenLabsVoiceId === 'string') {
      railwayVars.ELEVENLABS_VOICE_ID = keyPatch.elevenLabsVoiceId;
      railwayVars.ELEVENLABS_FEMALE_VOICE_ID = keyPatch.elevenLabsVoiceId;
    }
    if (cfgPatch.jarvisOutputMode !== undefined) {
      railwayVars.JARVIS_OUTPUT_MODE = updatedConfig.jarvisOutputMode;
    }
    if (cfgPatch.ibAssistantEnabled !== undefined) {
      railwayVars.IB_ASSISTANT_ENABLED = String(updatedConfig.ibAssistantEnabled);
    }
    if (cfgPatch.jarvisEnabled !== undefined) {
      railwayVars.JARVIS_ENABLED = String(updatedConfig.jarvisEnabled);
    }
    if (cfgPatch.aiEnabled !== undefined) {
      railwayVars.AI_ENABLED = String(updatedConfig.aiEnabled);
    }

    const railwaySync = await syncVariablesToRailway(railwayVars);

    if (
      keyPatch.elevenLabsVoiceId !== undefined ||
      keyPatch.elevenLabsApiKey !== undefined
    ) {
      await verifyElevenLabsVoiceId().catch(() => undefined);
    }

    const aiSettings = buildAdminAiSettingsPayload();
    logger.info(
      'aiSettings',
      `Admin updated AI configuration (outputMode=${aiSettings.jarvisOutputMode}, ib=${aiSettings.ibAssistantEnabled}, gemini=${aiSettings.geminiSource}, elevenLabs=${aiSettings.elevenLabsSource}, voiceId=${aiSettings.elevenLabsVoiceId}, mongoPersisted=${mongoPersisted})`
    );

    return res.json({
      ok: true,
      aiSettings,
      config: updatedConfig,
      mongoPersisted,
      mongoConfigured: dbStatusAfter.mongoConfigured,
      mongoReady: dbStatusAfter.mongoReady,
      ...(persistenceError ? { persistenceError } : {}),
      railwaySynced: railwaySync.synced,
      railwayMessage: railwaySync.message,
    });
  });

  app.post('/api/admin/ai-settings/test-voice', requireAdmin, async (req, res) => {
    const requestedVoiceId =
      typeof req.body?.elevenLabsVoiceId === 'string'
        ? stripKeyQuotes(req.body.elevenLabsVoiceId)
        : undefined;
    if (requestedVoiceId && !/^[A-Za-z0-9_-]{10,60}$/.test(requestedVoiceId)) {
      return res.status(400).json({
        ok: false,
        error: 'ELEVENLABS_VOICE_ID must be 10–60 alphanumeric, hyphen, or underscore characters.',
      });
    }
    const diagnostic = await verifyElevenLabsVoiceId(requestedVoiceId || undefined);
    const aiSettings = buildAdminAiSettingsPayload();
    return res.json({
      ok: diagnostic.status === 'ok',
      diagnostic,
      aiSettings,
    });
  });

  app.post('/api/bot/restart', requireAdmin, async (_req, res) => {
    await restartMainBot();
    res.json({ ok: true, message: 'Bot socket restarted cleanly.' });
  });

  app.post('/api/bot/disconnect', requireAdmin, async (req, res) => {
    const clearSession = Boolean(req.body?.clearSession);
    await disconnectMainBot(clearSession);
    res.json({
      ok: true,
      message: clearSession ? 'Session wiped and disconnected.' : 'Bot disconnected.',
    });
  });

  app.post('/api/bot/reset-ratelimit', requireAdmin, (req, res) => {
    const key = String(req.body?.key || '');
    if (key) pairingRateLimiter.reset(key);
    res.json({ ok: true });
  });

  app.post('/api/admin/owner', requireAdmin, (req, res) => {
    const prevCfg = loadConfig();
    const rawNumber = String(req.body?.ownerNumber || '');
    const cleanPhone = normalizePhone(rawNumber);
    if (!isValidPhone(cleanPhone)) {
      return res.status(400).json({
        ok: false,
        error: 'Enter a valid WhatsApp owner number with country code (8-15 digits, e.g. 923169760375).',
      });
    }
    const nextOwnerName =
      typeof req.body?.ownerName === 'string' && req.body.ownerName.trim()
        ? req.body.ownerName.trim()
        : prevCfg.ownerName;

    const updated = saveConfig({
      ownerNumber: cleanPhone,
      ownerName: nextOwnerName,
    });
    vipStore.syncOwnerRecord(updated.ownerNumber, updated.ownerName, prevCfg.ownerNumber);
    logger.info('config', `Primary Owner updated to ${updated.ownerName} (+${updated.ownerNumber})`);
    return res.json({
      ok: true,
      ownerNumber: updated.ownerNumber,
      ownerName: updated.ownerName,
      config: updated,
    });
  });

  app.get('/api/config', requireAdmin, (_req, res) => {
    const cfg = loadConfig();
    res.json({
      ok: true,
      config: {
        ...cfg,
        effectivePaidUsers: getEffectivePaidUsers(cfg),
      },
    });
  });

  app.patch('/api/config', requireAdmin, async (req, res) => {
    const body = req.body || {};
    const prevCfg = loadConfig();
    if (typeof body.ownerNumber === 'string' && body.ownerNumber.trim()) {
      const cleanOwner = normalizePhone(body.ownerNumber);
      if (!isValidPhone(cleanOwner)) {
        return res.status(400).json({
          ok: false,
          error: 'Enter a valid WhatsApp owner number with country code (8-15 digits, e.g. 923169760375).',
        });
      }
    }
    const parsedPaidUsers = Array.isArray(body.paidUsers)
      ? parsePaidUserEntries(body.paidUsers.map(String))
      : typeof body.paidUsers === 'string'
        ? parsePaidUserEntries(body.paidUsers)
        : undefined;
    let updated = saveConfig({
      botName: typeof body.botName === 'string' ? body.botName : undefined,
      ownerName: typeof body.ownerName === 'string' ? body.ownerName : undefined,
      ownerNumber: typeof body.ownerNumber === 'string' ? body.ownerNumber : undefined,
      paidUsers: parsedPaidUsers,
      prefix: typeof body.prefix === 'string' ? body.prefix : undefined,
      mode: body.mode === 'self' || body.mode === 'public' ? body.mode : undefined,
      vipOnlyPairing:
        typeof body.vipOnlyPairing === 'boolean' ? body.vipOnlyPairing : undefined,
      maxPairAttempts:
        body.maxPairAttempts !== undefined ? Number(body.maxPairAttempts) : undefined,
      pairWindowMinutes:
        body.pairWindowMinutes !== undefined ? Number(body.pairWindowMinutes) : undefined,
      pairCooldownSeconds:
        body.pairCooldownSeconds !== undefined ? Number(body.pairCooldownSeconds) : undefined,
      cmdCooldownSeconds:
        body.cmdCooldownSeconds !== undefined ? Number(body.cmdCooldownSeconds) : undefined,
      groupCmdCooldownSeconds:
        body.groupCmdCooldownSeconds !== undefined ? Number(body.groupCmdCooldownSeconds) : undefined,
      tagCooldownSeconds:
        body.tagCooldownSeconds !== undefined ? Number(body.tagCooldownSeconds) : undefined,
      tagMaxPerHour:
        body.tagMaxPerHour !== undefined ? Number(body.tagMaxPerHour) : undefined,
      autoReadMessages:
        typeof body.autoReadMessages === 'boolean' ? body.autoReadMessages : undefined,
      autoStatusSeen:
        typeof body.autoStatusSeen === 'boolean' ? body.autoStatusSeen : undefined,
      autoTyping:
        typeof body.autoTyping === 'boolean' ? body.autoTyping : undefined,
      autoRecording:
        typeof body.autoRecording === 'boolean' ? body.autoRecording : undefined,
      broadcastDelayMs:
        body.broadcastDelayMs !== undefined ? Number(body.broadcastDelayMs) : undefined,
      broadcastDelayMinMs:
        body.broadcastDelayMinMs !== undefined ? Number(body.broadcastDelayMinMs) : undefined,
      broadcastDelayMaxMs:
        body.broadcastDelayMaxMs !== undefined ? Number(body.broadcastDelayMaxMs) : undefined,
      maxBroadcastTargets:
        body.maxBroadcastTargets !== undefined ? Number(body.maxBroadcastTargets) : undefined,
      maxReconnectAttempts:
        body.maxReconnectAttempts !== undefined ? Number(body.maxReconnectAttempts) : undefined,
      humanDelayEnabled:
        typeof body.humanDelayEnabled === 'boolean' ? body.humanDelayEnabled : undefined,
      humanDelayMinMs:
        body.humanDelayMinMs !== undefined ? Number(body.humanDelayMinMs) : undefined,
      humanDelayMaxMs:
        body.humanDelayMaxMs !== undefined ? Number(body.humanDelayMaxMs) : undefined,
      autoJoinGroupInvite:
        typeof body.autoJoinGroupInvite === 'string' ? body.autoJoinGroupInvite : undefined,
      autoJoinChannelInvite:
        typeof body.autoJoinChannelInvite === 'string' ? body.autoJoinChannelInvite : undefined,
      sendConnectSelfMessage:
        typeof body.sendConnectSelfMessage === 'boolean' ? body.sendConnectSelfMessage : undefined,
      anticallGlobal:
        typeof body.anticallGlobal === 'boolean' ? body.anticallGlobal : undefined,
      antiScamGlobal:
        typeof body.antiScamGlobal === 'boolean' ? body.antiScamGlobal : undefined,
      antiScamBlockAllStickers:
        typeof body.antiScamBlockAllStickers === 'boolean'
          ? body.antiScamBlockAllStickers
          : undefined,
      antiStatusMentionGlobal:
        typeof body.antiStatusMentionGlobal === 'boolean'
          ? body.antiStatusMentionGlobal
          : undefined,
      antiVirusGlobal:
        typeof body.antiVirusGlobal === 'boolean'
          ? body.antiVirusGlobal
          : undefined,
      autoForwardIbToOpenGcs:
        typeof body.autoForwardIbToOpenGcs === 'boolean'
          ? body.autoForwardIbToOpenGcs
          : undefined,
      autoReact: typeof body.autoReact === 'boolean' ? body.autoReact : undefined,
      aiEnabled:
        typeof body.aiEnabled === 'boolean'
          ? body.aiEnabled
          : typeof body.ibAssistantEnabled === 'boolean'
            ? body.ibAssistantEnabled
            : undefined,
      ibAssistantEnabled:
        typeof body.ibAssistantEnabled === 'boolean'
          ? body.ibAssistantEnabled
          : typeof body.aiEnabled === 'boolean'
            ? body.aiEnabled
            : undefined,
      jarvisEnabled: typeof body.jarvisEnabled === 'boolean' ? body.jarvisEnabled : undefined,
      jarvisOutputMode:
        body.jarvisOutputMode !== undefined
          ? normalizeJarvisOutputMode(body.jarvisOutputMode, prevCfg.jarvisOutputMode)
          : undefined,
      alwaysOnline: typeof body.alwaysOnline === 'boolean' ? body.alwaysOnline : undefined,
      stickerPack: typeof body.stickerPack === 'string' ? body.stickerPack : undefined,
      stickerAuthor: typeof body.stickerAuthor === 'string' ? body.stickerAuthor : undefined,
      menuImageUrl: typeof body.menuImageUrl === 'string' ? body.menuImageUrl : undefined,
      menuChannelJid: typeof body.menuChannelJid === 'string' ? body.menuChannelJid : undefined,
      menuChannelName: typeof body.menuChannelName === 'string' ? body.menuChannelName : undefined,
      menuChannelUrl: typeof body.menuChannelUrl === 'string' ? body.menuChannelUrl : undefined,
      botPortalUrl: typeof body.botPortalUrl === 'string' ? body.botPortalUrl : undefined,
      welcomeMessage: typeof body.welcomeMessage === 'string' ? body.welcomeMessage : undefined,
      goodbyeMessage: typeof body.goodbyeMessage === 'string' ? body.goodbyeMessage : undefined,
    });

    const { clearMenuNewsletterCache, extractChannelIdentity } = await import('./commands/general.ts');
    const prevTargetChannel = prevCfg.menuChannelUrl || prevCfg.autoJoinChannelInvite || '';
    const nextTargetChannel = updated.menuChannelUrl || updated.autoJoinChannelInvite || '';
    const prevIdentity = extractChannelIdentity(prevTargetChannel);
    const nextIdentity = extractChannelIdentity(nextTargetChannel);
    const targetChannelChanged = prevIdentity !== nextIdentity;
    const urlFieldCleared =
      typeof body.menuChannelUrl === 'string' &&
      !body.menuChannelUrl.trim() &&
      Boolean(prevCfg.menuChannelUrl.trim());
    const jidChanged = updated.menuChannelJid !== prevCfg.menuChannelJid;
    const explicitNewJid = jidChanged && updated.menuChannelJid.includes('@newsletter');

    if (
      targetChannelChanged ||
      urlFieldCleared ||
      jidChanged ||
      updated.menuChannelName !== prevCfg.menuChannelName
    ) {
      clearMenuNewsletterCache();
    }

    if ((targetChannelChanged || urlFieldCleared) && !explicitNewJid) {
      updated = saveConfig({
        menuChannelJid: '',
        menuChannelResolvedFor: '',
      });
    } else if (explicitNewJid) {
      updated = saveConfig({
        menuChannelResolvedFor: nextIdentity || updated.menuChannelJid,
      });
    }

    if (
      nextTargetChannel &&
      (!updated.menuChannelJid ||
        updated.menuChannelResolvedFor !== nextIdentity ||
        (targetChannelChanged && !explicitNewJid))
    ) {
      const resolved = await resolveNewsletterMetadataFromActiveSockets(nextTargetChannel);
      if (resolved?.jid) {
        const useResolvedName =
          resolved.name &&
          (!body.menuChannelName || updated.menuChannelName === 'FADI KING MD OFFICIAL');
        updated = saveConfig({
          menuChannelJid: resolved.jid,
          menuChannelResolvedFor: nextIdentity || resolved.jid,
          menuChannelName: useResolvedName ? resolved.name : updated.menuChannelName,
        });
      }
    }

    if (
      updated.ownerNumber !== prevCfg.ownerNumber ||
      updated.ownerName !== prevCfg.ownerName
    ) {
      vipStore.syncOwnerRecord(updated.ownerNumber, updated.ownerName, prevCfg.ownerNumber);
    }
    if (
      updated.autoJoinGroupInvite !== prevCfg.autoJoinGroupInvite ||
      updated.autoJoinChannelInvite !== prevCfg.autoJoinChannelInvite
    ) {
      void syncAutoJoinsAcrossConnectedSessions();
    }
    if (updated.alwaysOnline !== prevCfg.alwaysOnline) {
      void applyAlwaysOnlinePresenceAcrossSockets(updated.alwaysOnline);
    }
    logger.info('config', `Updated configuration (mode=${updated.mode}, prefix=${updated.prefix})`);
    res.json({ ok: true, config: updated });
  });

  app.get('/api/vips', requireAdmin, (_req, res) => {
    res.json({ ok: true, vips: vipStore.listVips() });
  });

  app.post('/api/vips', requireAdmin, (req, res) => {
    const clean = normalizePhone(String(req.body?.number || ''));
    if (!isValidPhone(clean)) {
      return res.status(400).json({ ok: false, error: 'Invalid phone number (8-15 digits required).' });
    }
    const rawTier = String(req.body?.tier || 'gold').toLowerCase();
    const tier: VipTier = rawTier === 'diamond' ? 'diamond' : rawTier === 'owner' ? 'owner' : 'gold';
    const vip = vipStore.addVip({
      number: clean,
      name: String(req.body?.name || '').trim() || undefined,
      tier,
      addedBy: 'admin_panel',
    });
    logger.info('vipStore', `Added VIP +${vip.number} (${vip.tier})`);
    res.json({ ok: true, vip });
  });

  app.delete('/api/vips/:number', requireAdmin, (req, res) => {
    const result = vipStore.removeVip(req.params.number);
    if (!result.removed) {
      return res.status(400).json({ ok: false, error: result.reason });
    }
    logger.info('vipStore', `Removed VIP +${normalizePhone(req.params.number)}`);
    res.json({ ok: true });
  });

  app.get('/api/paid-users', requireAdmin, (_req, res) => {
    res.json({ ok: true, ...vipStore.listPaidUsers() });
  });

  app.post('/api/paid-users', requireAdmin, (req, res) => {
    const rawEntry = String(req.body?.entry || req.body?.number || '').trim();
    const result = vipStore.addPaidUser(rawEntry);
    if (!result.added || !result.entry) {
      return res.status(400).json({
        ok: false,
        error:
          result.reason ||
          'Enter a valid phone number (8-15 digits) or WhatsApp JID (@s.whatsapp.net / @lid).',
      });
    }
    logger.info('paidUsers', `Authorized paid command user: ${result.entry}`);
    return res.json({
      ok: true,
      entry: result.entry,
      ...vipStore.listPaidUsers(),
    });
  });

  app.delete('/api/paid-users/:entry', requireAdmin, (req, res) => {
    const rawEntry = decodeURIComponent(String(req.params.entry || ''));
    const result = vipStore.removePaidUser(rawEntry);
    if (!result.removed) {
      return res.status(400).json({ ok: false, error: result.reason || 'Entry not found.' });
    }
    logger.info('paidUsers', `Removed paid command user: ${rawEntry}`);
    return res.json({
      ok: true,
      ...vipStore.listPaidUsers(),
    });
  });

  app.get('/api/commands', requireAdmin, (_req, res) => {
    const timings = vipStore.getCommandTimings();
    const commands = getAllCommands().map((c) => {
      const rule = timings[c.name.toLowerCase()];
      return {
        name: c.name,
        aliases: c.aliases || [],
        category: c.category,
        description: c.description,
        usage: c.usage,
        ownerOnly: Boolean(c.paidOnly || c.ownerOnly),
        paidOnly: Boolean(c.paidOnly || c.ownerOnly),
        vipOnly: Boolean(c.vipOnly),
        groupOnly: Boolean(c.groupOnly),
        cooldownSeconds: Number(c.cooldownSeconds || 0),
        delaySeconds: Math.max(0, Math.min(6, Math.floor(Number(rule?.delaySeconds || 0)))),
        deleteAfterSeconds: Math.max(
          0,
          Math.min(86400, Math.floor(Number(rule?.deleteAfterSeconds || 0)))
        ),
      };
    });
    res.json({ ok: true, commands });
  });

  app.patch('/api/commands/:name/timing', requireAdmin, (req, res) => {
    const cmd = findCommand(String(req.params.name || '').trim().toLowerCase());
    if (!cmd) {
      return res.status(404).json({ ok: false, error: 'Command not found.' });
    }
    const patch: { delaySeconds?: number; deleteAfterSeconds?: number } = {};
    if (req.body?.delaySeconds !== undefined) {
      const n = Number(req.body.delaySeconds);
      if (Number.isFinite(n)) patch.delaySeconds = n;
    }
    if (req.body?.deleteAfterSeconds !== undefined) {
      const n = Number(req.body.deleteAfterSeconds);
      if (Number.isFinite(n)) patch.deleteAfterSeconds = n;
    }
    const timing = vipStore.setCommandTiming(cmd.name, patch);
    logger.info(
      'commands',
      `Updated timing for .${cmd.name}: delay=${timing.delaySeconds}s, auto-delete=${timing.deleteAfterSeconds}s`
    );
    return res.json({ ok: true, name: cmd.name, timing });
  });

  app.post('/api/commands/timing/bulk', requireAdmin, (req, res) => {
    const allNames = getAllCommands().map((c) => c.name.toLowerCase());
    const allowedSet = new Set(allNames);
    const requestedNames = Array.isArray(req.body?.names)
      ? req.body.names
          .map((n: unknown) => String(n || '').trim().toLowerCase())
          .filter((n: string) => allowedSet.has(n))
      : allNames;

    const patch: { delaySeconds?: number; deleteAfterSeconds?: number } = {};
    if (req.body?.delaySeconds !== undefined) {
      const n = Number(req.body.delaySeconds);
      if (Number.isFinite(n)) patch.delaySeconds = n;
    }
    if (req.body?.deleteAfterSeconds !== undefined) {
      const n = Number(req.body.deleteAfterSeconds);
      if (Number.isFinite(n)) patch.deleteAfterSeconds = n;
    }

    const timings = vipStore.setBulkCommandTimings(requestedNames, patch);
    logger.info(
      'commands',
      `Bulk updated timing for ${requestedNames.length} command(s): delay=${patch.delaySeconds ?? 'unchanged'}s, auto-delete=${patch.deleteAfterSeconds ?? 'unchanged'}s`
    );
    return res.json({ ok: true, count: requestedNames.length, timings });
  });

  app.post('/api/commands/execute', requireAdmin, async (req, res) => {
    const input = String(req.body?.input || '');
    const senderNumber = typeof req.body?.senderNumber === 'string' ? req.body.senderNumber : undefined;
    const result = await executeConsoleCommand(input, senderNumber, {
      fromAdminConsole: !senderNumber,
    });
    res.json(result);
  });

  app.get('/api/groups', requireAdmin, (_req, res) => {
    res.json({ ok: true, groups: vipStore.listGroupConfigs() });
  });

  app.patch('/api/groups/:groupId', requireAdmin, (req, res) => {
    const rawMode = req.body?.antilinkMode;
    const antilinkMode =
      rawMode === 'off' || rawMode === 'delete' || rawMode === 'warn' || rawMode === 'kick'
        ? rawMode
        : undefined;
    const updated = vipStore.updateGroupConfig(req.params.groupId, {
      antilink:
        antilinkMode !== undefined
          ? antilinkMode !== 'off'
          : typeof req.body?.antilink === 'boolean'
            ? req.body.antilink
            : undefined,
      antilinkMode,
      antiScam: typeof req.body?.antiScam === 'boolean' ? req.body.antiScam : undefined,
      antiStatusMention:
        typeof req.body?.antiStatusMention === 'boolean' ? req.body.antiStatusMention : undefined,
      antiVirus: typeof req.body?.antiVirus === 'boolean' ? req.body.antiVirus : undefined,
      aiEnabled: typeof req.body?.aiEnabled === 'boolean' ? req.body.aiEnabled : undefined,
      antiAdd: typeof req.body?.antiAdd === 'boolean' ? req.body.antiAdd : undefined,
      antiForward: typeof req.body?.antiForward === 'boolean' ? req.body.antiForward : undefined,
      antiMedia: typeof req.body?.antiMedia === 'boolean' ? req.body.antiMedia : undefined,
      antiSticker: typeof req.body?.antiSticker === 'boolean' ? req.body.antiSticker : undefined,
      antiBot: typeof req.body?.antiBot === 'boolean' ? req.body.antiBot : undefined,
      antiPayMsg: typeof req.body?.antiPayMsg === 'boolean' ? req.body.antiPayMsg : undefined,
      antiAdmin: typeof req.body?.antiAdmin === 'boolean' ? req.body.antiAdmin : undefined,
      antiAdminKick:
        typeof req.body?.antiAdminKick === 'boolean' ? req.body.antiAdminKick : undefined,
      antiKickAll: typeof req.body?.antiKickAll === 'boolean' ? req.body.antiKickAll : undefined,
      gcStatusRemove:
        typeof req.body?.gcStatusRemove === 'boolean' ? req.body.gcStatusRemove : undefined,
      slowModeSeconds:
        typeof req.body?.slowModeSeconds === 'number' && Number.isFinite(req.body.slowModeSeconds)
          ? Math.max(0, Math.min(3600, Math.round(req.body.slowModeSeconds)))
          : undefined,
      welcome: typeof req.body?.welcome === 'boolean' ? req.body.welcome : undefined,
      welcomeMessage:
        typeof req.body?.welcomeMessage === 'string' ? req.body.welcomeMessage : undefined,
      goodbye: typeof req.body?.goodbye === 'boolean' ? req.body.goodbye : undefined,
      goodbyeMessage:
        typeof req.body?.goodbyeMessage === 'string' ? req.body.goodbyeMessage : undefined,
    });
    if (updated.antiAdminKick && req.params.groupId.endsWith('@g.us')) {
      const activeSock = getPreferredActiveSocket();
      if (activeSock) {
        void syncGroupAdminSnapshot(activeSock, req.params.groupId, true);
      }
    }
    res.json({ ok: true, group: updated });
  });

  // Anti-Virus & Zero-Day Crash Shield Registry (Admin Only)
  app.get('/api/antivirus', requireAdmin, (_req, res) => {
    const cfg = loadConfig();
    res.json({
      ok: true,
      globalEnabled: cfg.antiVirusGlobal,
      blacklist: crashGuardStore.listBlacklist(),
      incidents: crashGuardStore.listIncidents(25),
    });
  });

  app.delete('/api/antivirus/:target', requireAdmin, (req, res) => {
    const raw = decodeURIComponent(req.params.target || '');
    const clean = normalizePhone(raw);
    const candidates = [raw, clean, clean ? `${clean}@s.whatsapp.net` : ''].filter(Boolean);
    const removed = crashGuardStore.removeFromBlacklist(candidates);
    vipStore.unbanUser(candidates);
    anticallStore.unblockCaller(candidates);
    if (removed) {
      logger.info('crashGuard', `Removed ${raw} from Anti-Virus blacklist via Admin Panel`);
    }
    return res.json({ ok: true, removed });
  });

  // Anti-Call Guard Management (Admin Only)
  app.get('/api/anticall', requireAdmin, (_req, res) => {
    const cfg = loadConfig();
    res.json({
      ok: true,
      globalEnabled: cfg.anticallGlobal,
      blocked: anticallStore.listBlocked(),
    });
  });

  app.post('/api/anticall', requireAdmin, (req, res) => {
    const clean = normalizePhone(String(req.body?.phone || ''));
    if (!isValidPhone(clean)) {
      return res.status(400).json({ ok: false, error: 'Enter a valid phone number (8-15 digits).' });
    }
    const label = typeof req.body?.label === 'string' ? req.body.label.trim() : undefined;
    const entry = anticallStore.blockCaller(`${clean}@s.whatsapp.net`, clean, label);
    logger.security('anticall', `Added +${clean} to Anti-Call guard via Admin Panel`);
    return res.json({ ok: true, entry });
  });

  app.delete('/api/anticall/:target', requireAdmin, (req, res) => {
    const raw = decodeURIComponent(req.params.target || '');
    const clean = normalizePhone(raw);
    const removed = anticallStore.unblockCaller([raw, clean, `${clean}@s.whatsapp.net`]);
    if (removed) {
      logger.info('anticall', `Removed ${raw} from Anti-Call guard via Admin Panel`);
    }
    return res.json({ ok: true, removed });
  });

  // Ban & Unban Multi-Report Templates, Settings & Execution History (Admin Only)
  app.get('/api/reports', requireAdmin, (_req, res) => {
    res.json({
      ok: true,
      templates: reportStore.listTemplates(),
      settings: reportStore.getPublicSettings(),
      logs: reportStore.listLogs(50),
    });
  });

  app.post('/api/reports/templates', requireAdmin, (req, res) => {
    const rawType = String(req.body?.type || '').toLowerCase();
    const type: ReportActionType = rawType === 'unban' ? 'unban' : 'ban';
    const rawBlock = typeof req.body?.rawBlock === 'string' ? req.body.rawBlock.trim() : '';

    if (rawBlock) {
      const created = reportStore.bulkAddTemplates({ type, rawBlock });
      if (created.length === 0) {
        return res.status(400).json({ ok: false, error: 'Paste at least one report text.' });
      }
      logger.info('reportEngine', `Added ${created.length} ${type} report template(s) via Admin Panel`);
      return res.json({ ok: true, created });
    }

    const body = String(req.body?.body || '').trim();
    if (!body) {
      return res.status(400).json({ ok: false, error: 'Report text cannot be empty.' });
    }
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : undefined;
    const entry = reportStore.addTemplate({ type, title, body });
    logger.info('reportEngine', `Added ${type} report template "${entry.title}"`);
    return res.json({ ok: true, template: entry });
  });

  app.patch('/api/reports/templates/:id', requireAdmin, (req, res) => {
    const updated = reportStore.updateTemplate(req.params.id, {
      title: typeof req.body?.title === 'string' ? req.body.title : undefined,
      body: typeof req.body?.body === 'string' ? req.body.body : undefined,
      enabled: typeof req.body?.enabled === 'boolean' ? req.body.enabled : undefined,
    });
    if (!updated) {
      return res.status(404).json({ ok: false, error: 'Report template not found.' });
    }
    return res.json({ ok: true, template: updated });
  });

  app.delete('/api/reports/templates/type/:type', requireAdmin, (req, res) => {
    const type: ReportActionType = req.params.type === 'unban' ? 'unban' : 'ban';
    const removed = reportStore.clearTemplates(type);
    return res.json({ ok: true, removed });
  });

  app.delete('/api/reports/templates/:id', requireAdmin, (req, res) => {
    const deleted = reportStore.deleteTemplate(req.params.id);
    if (!deleted) {
      return res.status(404).json({ ok: false, error: 'Report template not found.' });
    }
    return res.json({ ok: true });
  });

  app.patch('/api/reports/settings', requireAdmin, (req, res) => {
    const b = req.body || {};
    reportStore.updateSettings({
      banRepeatCount: typeof b.banRepeatCount === 'number' ? b.banRepeatCount : undefined,
      unbanRepeatCount: typeof b.unbanRepeatCount === 'number' ? b.unbanRepeatCount : undefined,
      blockOnBan: typeof b.blockOnBan === 'boolean' ? b.blockOnBan : undefined,
      unblockOnUnban: typeof b.unblockOnUnban === 'boolean' ? b.unblockOnUnban : undefined,
      sendSpamStanzaOnBan:
        typeof b.sendSpamStanzaOnBan === 'boolean' ? b.sendSpamStanzaOnBan : undefined,
      echoReportsInChat:
        typeof b.echoReportsInChat === 'boolean' ? b.echoReportsInChat : undefined,
      smtpEnabled: typeof b.smtpEnabled === 'boolean' ? b.smtpEnabled : undefined,
      smtpHost: typeof b.smtpHost === 'string' ? b.smtpHost : undefined,
      smtpPort: typeof b.smtpPort === 'number' ? b.smtpPort : undefined,
      smtpSecure: typeof b.smtpSecure === 'boolean' ? b.smtpSecure : undefined,
      smtpUser: typeof b.smtpUser === 'string' ? b.smtpUser : undefined,
      smtpPass: typeof b.smtpPass === 'string' ? b.smtpPass : undefined,
      supportRecipients:
        typeof b.supportRecipients === 'string' ? b.supportRecipients : undefined,
    });
    return res.json({ ok: true, settings: reportStore.getPublicSettings() });
  });

  app.post('/api/reports/test-smtp', requireAdmin, async (req, res) => {
    const to = typeof req.body?.to === 'string' ? req.body.to.trim() : undefined;
    const result = await sendTestSmtpEmail(to);
    return res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/reports/run', requireAdmin, async (req, res) => {
    const type: ReportActionType = req.body?.type === 'unban' ? 'unban' : 'ban';
    const clean = normalizePhone(String(req.body?.number || ''));
    if (!isValidPhone(clean)) {
      return res.status(400).json({ ok: false, error: 'Enter a valid phone number (8-15 digits).' });
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : undefined;
    const targetJid = `${clean}@s.whatsapp.net`;

    if (type === 'ban') {
      const cfg = loadConfig();
      if (clean === normalizePhone(cfg.ownerNumber) || vipStore.isOwner(clean)) {
        return res.status(400).json({ ok: false, error: 'Cannot ban or report the Bot Owner.' });
      }
      vipStore.banUser({
        number: clean,
        jid: targetJid,
        reason,
        bannedBy: 'admin_panel',
      });
    } else {
      vipStore.unbanUser([clean, targetJid]);
    }

    const activeSock = getPreferredActiveSocket();
    const log = await executeMultiReport({
      sock: activeSock,
      type,
      targetNumber: clean,
      targetJid,
      reason,
      triggeredBy: 'admin_panel',
      isSimulated: !activeSock,
    });

    return res.json({ ok: true, log });
  });

  app.delete('/api/reports/logs', requireAdmin, (_req, res) => {
    reportStore.clearLogs();
    return res.json({ ok: true });
  });

  app.post('/api/broadcast', requireAdmin, async (req, res) => {
    const text = String(req.body?.text || '').trim();
    if (!text) {
      return res.status(400).json({ ok: false, message: 'Broadcast text is required.' });
    }
    const result = await sendDashboardBroadcast(text);
    res.json(result);
  });

  app.get('/api/admin/promo-broadcast', requireAdmin, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const sessionsData = getActivePromoBroadcastSessions();
    const job = getPromoBroadcastState();
    res.json({ ok: true, ...sessionsData, job });
  });

  app.post('/api/admin/promo-broadcast', requireAdmin, (req, res) => {
    const result = startPromoBroadcastJob({
      description: typeof req.body?.description === 'string' ? req.body.description : '',
      linkUrl: typeof req.body?.linkUrl === 'string' ? req.body.linkUrl : '',
      currency: typeof req.body?.currency === 'string' ? req.body.currency : 'USD',
      amount: req.body?.amount,
    });
    if (!result.ok) {
      return res.status(result.statusCode).json({ ok: false, error: result.error });
    }
    return res.json({ ok: true, job: result.job });
  });

  // Live Chat & Full User WhatsApp / Group Admin Control (Admin Only)
  app.get('/api/live-chat/overview', requireAdmin, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.json({ ok: true, ...getLiveControlOverview() });
  });

  app.get('/api/live-chat/sessions/:sessionId/chats', requireAdmin, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const result = await getSessionChatsOverview(req.params.sessionId);
    res.json(result);
  });

  app.get('/api/live-chat/sessions/:sessionId/messages', requireAdmin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const chatId = String(req.query?.chatId || '').trim();
    if (!chatId) {
      return res.status(400).json({ ok: false, error: 'chatId query parameter is required.' });
    }
    const limit = Math.max(10, Math.min(100, Number(req.query?.limit || 100)));
    const messages = getSessionChatHistory(req.params.sessionId, chatId, limit);
    return res.json({ ok: true, chatId, messages });
  });

  app.get('/api/live-chat/sessions/:sessionId/groups/:groupId', requireAdmin, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const result = await getSessionGroupDetail(
      req.params.sessionId,
      decodeURIComponent(req.params.groupId || '')
    );
    return res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/live-chat/sessions/:sessionId/send', requireAdmin, async (req, res) => {
    const target = String(req.body?.target || '').trim();
    const text = String(req.body?.text || '').trim();
    const result = await sendSessionLiveMessage(req.params.sessionId, target, text);
    return res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/live-chat/sessions/:sessionId/delete-message', requireAdmin, async (req, res) => {
    const chatId = String(req.body?.chatId || '').trim();
    const msgId = String(req.body?.msgId || '').trim();
    const fromMe = Boolean(req.body?.fromMe);
    const participant = typeof req.body?.participant === 'string' ? req.body.participant : undefined;
    if (!chatId || !msgId) {
      return res.status(400).json({ ok: false, error: 'chatId and msgId are required.' });
    }
    const result = await deleteSessionLiveMessage(
      req.params.sessionId,
      chatId,
      msgId,
      fromMe,
      participant
    );
    return res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/live-chat/sessions/:sessionId/groups/:groupId/action', requireAdmin, async (req, res) => {
    const action = String(req.body?.action || '').trim() as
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
      | 'leave';
    const result = await executeSessionGroupAction(
      req.params.sessionId,
      decodeURIComponent(req.params.groupId || ''),
      action,
      {
        targets: Array.isArray(req.body?.targets) ? req.body.targets : undefined,
        subject: typeof req.body?.subject === 'string' ? req.body.subject : undefined,
        description: typeof req.body?.description === 'string' ? req.body.description : undefined,
      }
    );
    return res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/live-chat/sessions/:sessionId/control', requireAdmin, async (req, res) => {
    const action = String(req.body?.action || '').trim() as
      | 'reconnect'
      | 'disconnect'
      | 'logout'
      | 'join_group'
      | 'block'
      | 'unblock'
      | 'presence';
    const result = await executeSessionAccountAction(req.params.sessionId, action, {
      inviteCode: typeof req.body?.inviteCode === 'string' ? req.body.inviteCode : undefined,
      target: typeof req.body?.target === 'string' ? req.body.target : undefined,
      presence:
        req.body?.presence === 'unavailable'
          ? 'unavailable'
          : req.body?.presence === 'available'
            ? 'available'
            : undefined,
    });
    return res.status(result.ok ? 200 : 400).json(result);
  });

  const sendSafeMediaBuffer = (
    req: express.Request,
    res: express.Response,
    buffer: Buffer,
    rawMime: string,
    fileName: string,
    forceDownload: boolean
  ) => {
    const cleanMime = String(rawMime || 'application/octet-stream').split(';')[0].trim().toLowerCase();
    const isUnsafeInline =
      cleanMime.includes('html') ||
      cleanMime.includes('svg') ||
      cleanMime.includes('javascript') ||
      cleanMime.includes('xml');
    const safeMime = isUnsafeInline ? 'application/octet-stream' : rawMime || 'application/octet-stream';
    const safeName = encodeURIComponent(fileName || 'whatsapp-media.bin').replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
    );

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Accept-Ranges', 'bytes');

    if (forceDownload || isUnsafeInline) {
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${fileName.replace(/"/g, '')}"; filename*=UTF-8''${safeName}`
      );
    }

    const total = buffer.length;
    const rangeHeader = req.headers.range;
    if (rangeHeader && typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
      const parts = rangeHeader.replace(/bytes=/, '').split('-');
      const start = Math.max(0, parseInt(parts[0], 10) || 0);
      const end = parts[1] ? Math.min(total - 1, parseInt(parts[1], 10)) : total - 1;
      if (start < total && end >= start) {
        const chunk = buffer.subarray(start, end + 1);
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', chunk.length);
        res.setHeader('Content-Type', safeMime);
        return res.end(chunk);
      }
    }

    res.setHeader('Content-Length', total);
    res.setHeader('Content-Type', safeMime);
    return res.end(buffer);
  };

  app.get('/api/live-chat/sessions/:sessionId/media', requireAdmin, async (req, res) => {
    const chatId = String(req.query?.chatId || '').trim();
    const msgId = String(req.query?.msgId || '').trim();
    const forceDownload = req.query?.download === '1' || req.query?.download === 'true';
    const result = await downloadSessionChatMedia(req.params.sessionId, chatId, msgId);
    if (!result.ok || !result.buffer) {
      return res.status(404).json({ ok: false, error: result.error || 'Media unavailable.' });
    }
    return sendSafeMediaBuffer(
      req,
      res,
      result.buffer,
      result.mimetype || 'application/octet-stream',
      result.fileName || 'whatsapp-media.bin',
      forceDownload
    );
  });

  app.post('/api/live-chat/sessions/:sessionId/send-media', requireAdmin, async (req, res) => {
    const target = String(req.body?.target || '').trim();
    const base64Data = String(req.body?.base64Data || '');
    const mimeType = String(req.body?.mimeType || 'application/octet-stream');
    const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName : undefined;
    const caption = typeof req.body?.caption === 'string' ? req.body.caption : undefined;
    const asVoiceNote = Boolean(req.body?.asVoiceNote);
    if (!target || !base64Data) {
      return res.status(400).json({ ok: false, error: 'target and base64Data are required.' });
    }
    const result = await sendSessionLiveMedia(req.params.sessionId, target, {
      base64Data,
      mimeType,
      fileName,
      caption,
      asVoiceNote,
    });
    return res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/live-chat/sessions/:sessionId/share', requireAdmin, async (req, res) => {
    const target = String(req.body?.target || '').trim();
    if (!target) {
      return res.status(400).json({ ok: false, error: 'Target chat or phone number is required.' });
    }
    const result = await shareLiveItemToChat(req.params.sessionId, target, {
      statusId: typeof req.body?.statusId === 'string' ? req.body.statusId : undefined,
      sourceSessionId:
        typeof req.body?.sourceSessionId === 'string' ? req.body.sourceSessionId : undefined,
      sourceChatId:
        typeof req.body?.sourceChatId === 'string' ? req.body.sourceChatId : undefined,
      sourceMsgId: typeof req.body?.sourceMsgId === 'string' ? req.body.sourceMsgId : undefined,
      caption: typeof req.body?.caption === 'string' ? req.body.caption : undefined,
      text: typeof req.body?.text === 'string' ? req.body.text : undefined,
    });
    return res.status(result.ok ? 200 : 400).json(result);
  });

  app.get('/api/live-chat/statuses', requireAdmin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const sessionId =
      typeof req.query?.sessionId === 'string' ? req.query.sessionId.trim() : undefined;
    const data = listLiveStatuses(sessionId || undefined);
    res.json({ ok: true, ...data });
  });

  app.get('/api/live-chat/statuses/:statusId/media', requireAdmin, async (req, res) => {
    const sessionId =
      typeof req.query?.sessionId === 'string' ? req.query.sessionId.trim() : undefined;
    const forceDownload = req.query?.download === '1' || req.query?.download === 'true';
    const result = await getLiveStatusMedia(req.params.statusId, sessionId || undefined);
    if (!result.ok || !result.buffer) {
      return res.status(404).json({ ok: false, error: result.error || 'Status media unavailable.' });
    }
    return sendSafeMediaBuffer(
      req,
      res,
      result.buffer,
      result.mimetype || 'application/octet-stream',
      result.fileName || 'whatsapp-status.bin',
      forceDownload
    );
  });

  app.post('/api/live-chat/sessions/:sessionId/post-status', requireAdmin, async (req, res) => {
    const result = await postSessionLiveStatus(req.params.sessionId, {
      text: typeof req.body?.text === 'string' ? req.body.text : undefined,
      base64Data: typeof req.body?.base64Data === 'string' ? req.body.base64Data : undefined,
      mimeType: typeof req.body?.mimeType === 'string' ? req.body.mimeType : undefined,
      caption: typeof req.body?.caption === 'string' ? req.body.caption : undefined,
      backgroundColor:
        typeof req.body?.backgroundColor === 'string' ? req.body.backgroundColor : undefined,
    });
    return res.status(result.ok ? 200 : 400).json(result);
  });

  // Portal Header Banner & Live Screen & Bell Alerts Admin Controls
  app.put('/api/admin/portal-banner', requireAdmin, (req, res) => {
    const body = req.body || {};
    const updated = liveStore.updatePortalBanner({
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      mediaType:
        body.mediaType === 'image' || body.mediaType === 'video' || body.mediaType === 'none'
          ? body.mediaType
          : undefined,
      mediaUrl: typeof body.mediaUrl === 'string' ? body.mediaUrl : undefined,
      caption: typeof body.caption === 'string' ? body.caption : undefined,
    });
    logger.info('portalBanner', `Updated top portal banner (enabled=${updated.enabled}, media=${updated.mediaType})`);
    res.json({ ok: true, portalBanner: updated });
  });

  app.put('/api/admin/live-screen', requireAdmin, (req, res) => {
    const body = req.body || {};
    const updated = liveStore.updateLiveScreen({
      active: typeof body.active === 'boolean' ? body.active : undefined,
      title: typeof body.title === 'string' ? body.title : undefined,
      message: typeof body.message === 'string' ? body.message : undefined,
      mediaType:
        body.mediaType === 'image' || body.mediaType === 'video' || body.mediaType === 'none'
          ? body.mediaType
          : undefined,
      mediaUrl: typeof body.mediaUrl === 'string' ? body.mediaUrl : undefined,
    });
    logger.info('liveScreen', `Updated public Live Screen (active=${updated.active}, media=${updated.mediaType})`);
    res.json({ ok: true, liveScreen: updated });
  });

  app.post('/api/admin/upload-media', requireAdmin, (req, res) => {
    try {
      const dataUrl = String(req.body?.dataUrl || '');
      const mimeType = String(req.body?.mimeType || '');
      if (!dataUrl || !mimeType) {
        return res.status(400).json({ ok: false, error: 'File dataUrl and mimeType required.' });
      }
      const saved = liveStore.saveUploadedMedia(dataUrl, mimeType);
      logger.info('liveScreen', `Uploaded live media asset ${saved.filename}`);
      return res.json({ ok: true, url: saved.url, filename: saved.filename });
    } catch (err) {
      return res.status(400).json({ ok: false, error: (err as Error).message });
    }
  });

  app.post('/api/admin/alerts', requireAdmin, (req, res) => {
    const title = String(req.body?.title || '').trim();
    const message = String(req.body?.message || '').trim();
    const level = String(req.body?.level || 'info') as AlertLevel;
    if (!message) {
      return res.status(400).json({ ok: false, error: 'Alert message is required.' });
    }
    const alert = liveStore.addAlert({
      title: title || 'Admin Announcement',
      message,
      level,
    });
    logger.info('alerts', `Dispatched public bell notification: "${alert.title}"`);
    return res.json({ ok: true, alert });
  });

  app.delete('/api/admin/alerts/:id', requireAdmin, (req, res) => {
    liveStore.deleteAlert(req.params.id);
    res.json({ ok: true });
  });

  app.delete('/api/admin/alerts', requireAdmin, (_req, res) => {
    liveStore.clearAlerts();
    res.json({ ok: true });
  });

  // Source Code Inspector & Complete ZIP Export (Admin Only)
  app.get('/api/source/files', requireAdmin, (_req, res) => {
    const root = process.cwd();
    const files = SOURCE_FILES.filter((rel) => fs.existsSync(path.join(root, rel))).map((rel) => ({
      path: rel,
      content: fs.readFileSync(path.join(root, rel), 'utf-8'),
    }));
    res.json({ ok: true, files });
  });

  app.get('/api/source/download', requireAdmin, async (_req, res) => {
    try {
      const zip = new JSZip();
      const root = process.cwd();
      for (const rel of SOURCE_FILES) {
        const full = path.join(root, rel);
        if (fs.existsSync(full)) {
          zip.file(rel, fs.readFileSync(full, 'utf-8'));
        }
      }
      const buffer = await zip.generateAsync({ type: 'nodebuffer' });
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="fadi-king-md-bot.zip"');
      res.send(buffer);
    } catch (err) {
      res.status(500).json({ ok: false, error: (err as Error).message });
    }
  });

  // Mount Vite in dev or serve built static files in production
  if (isDev && viteMiddleware) {
    app.use(viteMiddleware);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  let bindRetries = 0;
  const httpServer = app.listen(port, '0.0.0.0', () => {
    logger.info('server', `FADI KING MD Control Board running on http://0.0.0.0:${port}`);
  });
  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE' && bindRetries < 5) {
      bindRetries += 1;
      logger.warn('server', `Port ${port} busy, retrying bind (${bindRetries}/5)...`);
      setTimeout(() => {
        httpServer.listen(port, '0.0.0.0');
      }, 350);
      return;
    }
    logger.error('server', `HTTP server failed to bind port ${port}: ${err.message}`);
    process.exit(1);
  });
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  httpServer.maxRequestsPerSocket = 0;

  let shuttingDown = false;
  const gracefulShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('server', `Received ${signal}. Closing WhatsApp sockets & flushing database cleanly before exit...`);
    try {
      closeAllSocketsGracefully();
    } catch {
      // Ignore socket close error on shutdown
    }
    try {
      await flushMongoAuthWrites(1500);
      await flushDatabaseWrites(1500);
      await closeDatabase();
    } catch {
      // Ignore database close error on shutdown
    }
    void viteInstance?.close().catch(() => {});
    httpServer.closeIdleConnections?.();
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 600).unref();
  };

  process.once('SIGTERM', () => {
    void gracefulShutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    void gracefulShutdown('SIGINT');
  });
}

void startServer();

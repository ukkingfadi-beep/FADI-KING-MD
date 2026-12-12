import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import { loadConfig, normalizePhone } from '../config/bot.config.ts';
import { findCommand } from '../commands/index.ts';
import type { CommandContext } from '../commands/types.ts';
import { isGeminiConfigured } from '../utils/geminiService.ts';
import {
  appendFadiKingPromoIfRelevant,
  generateJarvisReply,
  sanitizePersonaText,
  stripBotMentionFromText,
  synthesizeJarvisFemaleVoice,
} from '../utils/jarvisService.ts';
import {
  detectAndParseImageIntent,
  generateCustomVisualPng,
} from '../utils/aiImageGenerator.ts';
import {
  extractBodyText,
  extractContextInfo,
  getBotJids,
  hasValidMediaPayload,
  isLidUser,
  jidUserPart,
  normalizeBareJid,
  rememberUserName,
  resolveSenderInfo,
  unwrapMessage,
} from '../utils/jidHelper.ts';
import { logger } from '../utils/logger.ts';
import {
  downloadMessageMedia,
  extractQuotedMessage,
  isViewOnceMediaMessage,
  unwrapViewOnce,
} from '../utils/mediaHelper.ts';
import { inspectAndMitigateThreat } from '../utils/crashGuard.ts';
import { getRecentChatMessages, recordChatMessage } from '../utils/chatHistoryStore.ts';
import {
  getMandatoryPaceDelayMs,
  pacedGroupParticipantsUpdate,
  pacedRelayMessage,
  pacedSendMessage,
  runPacedReceiptAction,
} from '../utils/actionPacer.ts';
import { commandRateLimiter, getRandomDelayMs } from '../utils/rateLimiter.ts';
import { formatDurationHuman } from '../utils/reminderStore.ts';
import { vipStore } from '../utils/vipStore.ts';
import {
  consumeOneShotVoiceChg,
  convertVoiceNoteToFemaleVoice,
  isBotGeneratedVoiceMsgId,
  isReplyToConvertedVoiceSource,
  markBotGeneratedVoiceMsgId,
  markVoiceChgSourceReplyHandled,
  releaseVoiceChgMsg,
  tryLockVoiceChgMsg,
} from '../utils/voiceChanger.ts';
import {
  dispatchOpenGcProtectedPost,
  enforceAdvancedGroupGuards,
  enforceAntilink,
  enforceAntiScam,
  enforceAntiStatusMention,
  enforceGcStatusRemove,
  handleAntidelete,
  syncGroupAdminSnapshot,
} from './group.ts';

const DEFAULT_FALLBACK_REACTS = ['👍', '✨', '👌', '💯'];

const TEXT_REACT_RULES: Array<{ pattern: RegExp; emoji: string }> = [
  {
    pattern:
      /\b(salam|assalam\w*|walaikum\w*|mashallah|inshallah|alhamdulillah|subhanallah|astaghfirullah|jazakallah|ameen|allah|dua|namaz|jumma\w*|eid\s*mubarak|ramzan|ramadan|naat|madina|bismillah)\b/i,
    emoji: '🤲',
  },
  {
    pattern: /(\b(haha+|hehe+|hihi+|lmao|lmfao|rofl|lolz?|mazak|funny|joke|latifa|chutkula)\b|😂|🤣)/i,
    emoji: '😂',
  },
  {
    pattern:
      /(\b(love\s*you|i\s*love|pyar|pyaar|ishq|mohabbat|dil|jaan|janu|habibi|shayari|ghazal|miss\s*you|miss\s*u|sweetheart)\b|❤️|💖|💕|😍|🥰|😘|💘)/i,
    emoji: '❤️',
  },
  {
    pattern:
      /(\b(sad|dukh|udaas|udas|dard|rona|ro\s*raha|cry|crying|sorry|maaf|maafi|broken|heartbroken|afsos|miss\s*kr|akela)\b|😭|😢|🥺|💔|😔)/i,
    emoji: '🥺',
  },
  {
    pattern:
      /(\b(congrat\w*|mubarak\w*|birthday|bday|hbd|anniversary|party|celebrat\w*|jeeta|jeet\s*gaya|winner|passed|graduat\w*)\b|🎉|🥳|🎂|🎈)/i,
    emoji: '🎉',
  },
  {
    pattern:
      /(\b(gussa|angry|bakwas|shut\s*up|chup\s*kar|pagal|bewakoof|hate|irritat\w*|bkwas)\b|😤|😡|🤬)/i,
    emoji: '😤',
  },
  {
    pattern:
      /(\b(thank\s*you|thanks|thanku|thnx|ty|shukriya|mehrbani|jazak|wah|kamaal|kamal|amazing|awesome|zabardast|superb|mast|fantastic|brilliant|legend|king|pro|best|great|excellent|nice|good\s*job|well\s*done)\b|🔥|👑|💯|👏)/i,
    emoji: '🔥',
  },
  {
    pattern:
      /(\b(cricket|match|psl|ipl|world\s*cup|babar|kohli|rizwan|shaheen|six|wicket|goal|football|pubg|free\s*fire|freefire|bgmi|ludo|gaming|clutch|booyah)\b|🏏|⚽|🎮|🏆)/i,
    emoji: '🏆',
  },
  {
    pattern:
      /(\b(chai|tea|coffee|biryani|pizza|burger|shawarma|karahi|khana|dinner|lunch|nashta|breakfast|samosa|pakora|ice\s*cream|mango|food)\b|☕|🍛|🍕|🍔)/i,
    emoji: '☕',
  },
  {
    pattern: /(\b(good\s*morning|morning|subah\s*bakhair|gm)\b|☀️|🌅)/i,
    emoji: '☀️',
  },
  {
    pattern: /(\b(good\s*night|night|shab\s*bakhair|gn|so\s*raha|neend|sleep|sone\s*chala)\b|😴|🌙|🛌)/i,
    emoji: '🌙',
  },
  {
    pattern:
      /(\b(paisa|paise|money|cash|jazzcash|easypaisa|sadapay|nayapay|bank|salary|profit|dollar|usd|pkr|crypto|btc|usdt)\b|💰|💵)/i,
    emoji: '💰',
  },
  {
    pattern: /(\b(hello|hi|hey|helo|hy|how\s*are\s*you|kya\s*haal|theek\s*ho|kaisa\s*hai|kese\s*ho|kesy\s*ho|kya\s*chal)\b|👋)/i,
    emoji: '👋',
  },
  {
    pattern: /\b(song|music|naat|qawwali|mp3|audio|play|singer|album|lyrics)\b|🎵|🎶/i,
    emoji: '🎵',
  },
];

const MIRRORABLE_EMOJIS = ['👍', '👏', '🤩', '🙌', '✨', '😎', '🤯', '🫡', '👌', '🤝', '🫶', '💥', '🌟'];

export function pickContextAutoReactEmoji(msg: WAMessage, body: string): string {
  const trimmed = body.trim();
  const unwrapped = unwrapMessage(msg.message);

  // 1. Check explicit command invocation
  if (/^[./!]\s*[a-z0-9]/i.test(trimmed)) {
    return '⚡';
  }

  // 2. Analyze text / caption semantics first so captioned media gets mood-accurate reactions
  if (trimmed) {
    for (const rule of TEXT_REACT_RULES) {
      if (rule.pattern.test(trimmed)) {
        return rule.emoji;
      }
    }

    if (
      /\?$/.test(trimmed) ||
      /\b(what|why|how|when|where|who|kya|kaise|kesy|kyun|kahan|kab|kaun|help|madad|batao)\b/i.test(
        trimmed
      )
    ) {
      return '🤔';
    }

    if (/https?:\/\/|chat\.whatsapp\.com|wa\.me\/|youtu\.be\/|tiktok\.com|instagram\.com/i.test(trimmed)) {
      return '🔗';
    }

    for (const em of MIRRORABLE_EMOJIS) {
      if (trimmed.includes(em)) {
        return em;
      }
    }
  }

  // 3. Match non-text / media message types cleanly
  if (unwrapped?.stickerMessage) return '🎭';
  if (unwrapped?.audioMessage) return unwrapped.audioMessage.ptt ? '🎙️' : '🎵';
  if (unwrapped?.videoMessage || unwrapped?.ptvMessage) return '🎬';
  if (unwrapped?.imageMessage) return '📸';
  if (unwrapped?.documentMessage) return '📄';
  if (
    unwrapped?.pollCreationMessage ||
    unwrapped?.pollCreationMessageV2 ||
    unwrapped?.pollCreationMessageV3
  ) {
    return '📊';
  }
  if (unwrapped?.contactMessage || unwrapped?.contactsArrayMessage) return '📇';
  if (unwrapped?.locationMessage || unwrapped?.liveLocationMessage) return '📍';

  // 4. Consistent natural reaction for plain conversational text
  const seed = trimmed.length + (trimmed.charCodeAt(0) || 0);
  return DEFAULT_FALLBACK_REACTS[seed % DEFAULT_FALLBACK_REACTS.length];
}

const processedMsgIds = new Set<string>();
const aiBotSentMsgIds = new Set<string>();
const afkNoticeCooldown = new Map<string, number>();
const bannedNoticeCooldown = new Map<string, number>();
const ownerDeniedNoticeCooldown = new Map<string, number>();
const autoReactChatCooldown = new Map<string, number>();
const assistantChatCooldown = new Map<string, number>();
const assistantInFlightChats = new Set<string>();
let lastMissingGeminiWarnAt = 0;

function rememberAiBotSentMsgId(id: string | undefined | null): void {
  if (!id) return;
  aiBotSentMsgIds.add(id);
  if (aiBotSentMsgIds.size > 500) {
    const first = aiBotSentMsgIds.values().next().value;
    if (first) aiBotSentMsgIds.delete(first);
  }
}

async function notifyIfMentionedAfk(
  sock: WASocket,
  msg: WAMessage,
  chatId: string,
  senderCandidates: string[]
): Promise<void> {
  if (msg.key.fromMe) return;
  const ctxInfo = extractContextInfo(msg.message);
  if (!ctxInfo) return;

  const targetJids = new Set<string>();
  if (Array.isArray(ctxInfo.mentionedJid)) {
    for (const j of ctxInfo.mentionedJid) {
      const bare = normalizeBareJid(j);
      if (bare) targetJids.add(bare);
    }
  }
  if (ctxInfo.participant) {
    const bare = normalizeBareJid(ctxInfo.participant);
    if (bare) targetJids.add(bare);
  }
  if (targetJids.size === 0) return;

  const senderParts = new Set(senderCandidates.map((c) => jidUserPart(c)));
  const botParts = new Set((await getBotJids(sock)).map((j) => jidUserPart(j)));

  for (const jid of targetJids) {
    const candidates = [jid];
    if (jid.endsWith('@lid') && sock.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const pn = await sock.signalRepository.lidMapping.getPNForLID(jid);
        if (pn) candidates.push(normalizeBareJid(pn));
      } catch {
        // Ignore missing LID mapping
      }
    }
    if (candidates.some((c) => senderParts.has(jidUserPart(c)) || botParts.has(jidUserPart(c)))) {
      continue;
    }

    const afkEntry = vipStore.findAfkUser(candidates);
    if (!afkEntry) continue;

    const cdKey = `${chatId}:${afkEntry.number}`;
    const now = Date.now();
    if (now - (afkNoticeCooldown.get(cdKey) || 0) < 20_000) continue;
    afkNoticeCooldown.set(cdKey, now);
    if (afkNoticeCooldown.size > 400) {
      const oldest = afkNoticeCooldown.keys().next().value;
      if (oldest) afkNoticeCooldown.delete(oldest);
    }

    const mentionJid = afkEntry.jid || `${afkEntry.number}@s.whatsapp.net`;
    const awayDur = formatDurationHuman(Math.max(1000, now - afkEntry.since));
    await pacedSendMessage(
      sock,
      chatId,
      {
        text: [
          `💤 *@${afkEntry.number} is currently AFK*`,
          `• Reason: ${afkEntry.reason || 'Away from keyboard'}`,
          `• Away for: ${awayDur}`,
        ].join('\n'),
        mentions: [mentionJid],
      },
      { quoted: msg },
      { waitIfIdle: true }
    ).catch(() => {});
    break;
  }
}

export interface IncomingMessageHandlerOptions {
  sessionKey?: string;
  onConnectionLost?: (err: unknown) => void;
}

export function isTransportDisconnectError(err: unknown): boolean {
  const msg = String((err as Error | undefined)?.message || err || '');
  const code = Number(
    (err as { output?: { statusCode?: number }; statusCode?: number } | undefined)?.output?.statusCode ??
      (err as { statusCode?: number } | undefined)?.statusCode ??
      0
  );
  if (code === 408 || code === 428 || code === 440 || code === 503 || code === 515) {
    return true;
  }
  if (/upload timeout|media upload/i.test(msg)) {
    return false;
  }
  return /connection closed|connection lost|timed out|not connected|stream errored|websocket/i.test(msg);
}

async function sendWithTimeout(
  targetSock: WASocket,
  targetJid: string,
  content: Parameters<WASocket['sendMessage']>[1],
  options?: Parameters<WASocket['sendMessage']>[2]
) {
  return pacedSendMessage(targetSock, targetJid, content, options);
}

function markProcessed(id: string | undefined | null, sessionKey = 'main'): boolean {
  if (!id) return true;
  const scopedKey = `${sessionKey || 'main'}:${id}`;
  if (processedMsgIds.has(scopedKey)) return false;
  processedMsgIds.add(scopedKey);
  if (processedMsgIds.size > 1500) {
    const first = processedMsgIds.values().next().value;
    if (first) processedMsgIds.delete(first);
  }
  return true;
}

async function resolveActivePairedUser(
  sock: WASocket,
  msg: WAMessage,
  senderCandidates: string[],
  senderNumbers: string[]
): Promise<boolean> {
  const isRegistered = sock.authState?.creds?.registered !== false;
  const hasSocketIdentity = Boolean(sock.user?.id || sock.authState?.creds?.me?.id);
  if (!isRegistered || !hasSocketIdentity) {
    return false;
  }

  const botJids = await getBotJids(sock);
  if (botJids.length === 0) {
    return false;
  }

  if (msg.key?.fromMe) {
    return true;
  }

  const botBareJids = new Set(
    botJids.map((j) => normalizeBareJid(j).toLowerCase()).filter(Boolean)
  );
  const botPhones = new Set(
    botJids
      .filter((j) => j.endsWith('@s.whatsapp.net'))
      .map((j) => normalizePhone(jidUserPart(j)))
      .filter(Boolean)
  );

  if (senderCandidates.some((c) => botBareJids.has(normalizeBareJid(c).toLowerCase()))) {
    return true;
  }
  if (senderNumbers.some((n) => Boolean(n) && botPhones.has(normalizePhone(n)))) {
    return true;
  }

  return false;
}

export async function handleIncomingMessage(
  sock: WASocket,
  msg: WAMessage,
  getCachedMessage?: (chatId: string, msgId: string) => WAMessage | undefined,
  sessionOrOptions?: string | IncomingMessageHandlerOptions
): Promise<void> {
  const handlerOpts: IncomingMessageHandlerOptions =
    typeof sessionOrOptions === 'string'
      ? { sessionKey: sessionOrOptions }
      : sessionOrOptions || {};
  const sessionKey = handlerOpts.sessionKey || 'main';
  const onConnectionLost = handlerOpts.onConnectionLost;

  try {
    if (!msg.message || !msg.key?.remoteJid) return;
    const cfg = loadConfig();
    if (msg.key.remoteJid === 'status@broadcast') {
      if (cfg.autoStatusSeen && !msg.key.fromMe && msg.key.id) {
        const statusKey = msg.key;
        const t = setTimeout(() => {
          void runPacedReceiptAction(sock, () => sock.readMessages([statusKey])).catch(() => {});
        }, getRandomDelayMs(1500, 3200));
        t.unref?.();
      }
      return;
    }

    // Handle antidelete revoke events before filtering body text
    if (msg.message.protocolMessage?.type === 0 && getCachedMessage) {
      await handleAntidelete(sock, msg, getCachedMessage);
      return;
    }

    if (await inspectAndMitigateThreat(sock, msg)) return;

    if (!markProcessed(msg.key.id, sessionKey)) return;

    const chatId = msg.key.remoteJid;
    const isGroup = chatId.endsWith('@g.us');

    if (cfg.autoReadMessages && msg.key.id && !msg.key.fromMe) {
      const readKey = msg.key;
      const readTimer = setTimeout(() => {
        void runPacedReceiptAction(sock, () => sock.readMessages([readKey])).catch(() => {});
      }, getRandomDelayMs(1400, 3000));
      readTimer.unref?.();
    }

    let passiveStartTimer: NodeJS.Timeout | undefined;
    let passivePresenceTimer: NodeJS.Timeout | undefined;
    const cancelPassivePresence = () => {
      if (passiveStartTimer) {
        clearTimeout(passiveStartTimer);
        passiveStartTimer = undefined;
      }
      if (passivePresenceTimer) {
        clearTimeout(passivePresenceTimer);
        passivePresenceTimer = undefined;
      }
    };

    if (!msg.key.fromMe && (cfg.autoRecording || cfg.autoTyping)) {
      const mode = cfg.autoRecording ? 'recording' : 'composing';
      passiveStartTimer = setTimeout(() => {
        void sock.sendPresenceUpdate(mode, chatId).catch(() => {});
      }, getRandomDelayMs(350, 850));
      passiveStartTimer.unref?.();
      passivePresenceTimer = setTimeout(() => {
        void sock.sendPresenceUpdate('paused', chatId).catch(() => {});
      }, 3600);
      if (typeof passivePresenceTimer.unref === 'function') passivePresenceTimer.unref();
    }

    const { senderJid, senderCandidates, senderNumber } = await resolveSenderInfo(sock, msg);
    rememberUserName(senderJid, msg.pushName);
    rememberUserName(senderNumber, msg.pushName);
    const senderNumbers = Array.from(
      new Set(
        [
          senderNumber,
          ...senderCandidates
            .filter((j) => j.endsWith('@s.whatsapp.net'))
            .map((j) => normalizePhone(jidUserPart(j))),
        ].filter(Boolean)
      )
    );
    const isActivePairedUser = await resolveActivePairedUser(
      sock,
      msg,
      senderCandidates,
      senderNumbers
    );
    const isVip = isActivePairedUser || senderNumbers.some((num) => vipStore.isVip(num));
    const bannedEntry = !isActivePairedUser
      ? vipStore.isUserBanned([senderNumber, senderJid, ...senderCandidates])
      : null;

    const body = extractBodyText(msg.message).trim();

    // Enforce group GCstatusremove, Anti-Status-Mention & Anti-Scam BEFORE empty-body exit
    if (isGroup) {
      if (vipStore.getGroupConfig(chatId).antiAdminKick) {
        void syncGroupAdminSnapshot(sock, chatId);
      }

      const gcStatusBlocked = await enforceGcStatusRemove(
        sock,
        msg,
        body,
        chatId,
        senderCandidates,
        isActivePairedUser
      );
      if (gcStatusBlocked) return;

      const mentionBlocked = await enforceAntiStatusMention(
        sock,
        msg,
        body,
        chatId,
        senderCandidates,
        isActivePairedUser
      );
      if (mentionBlocked) return;

      const antilinkBlocked = await enforceAntilink(
        sock,
        msg,
        body,
        chatId,
        senderCandidates,
        isActivePairedUser
      );
      if (antilinkBlocked) return;

      const scamBlocked = await enforceAntiScam(
        sock,
        msg,
        body,
        chatId,
        senderCandidates,
        isActivePairedUser
      );
      if (scamBlocked) return;

      const advancedBlocked = await enforceAdvancedGroupGuards(
        sock,
        msg,
        chatId,
        senderCandidates,
        isActivePairedUser
      );
      if (advancedBlocked) return;
    }

    // Auto-React on incoming messages when enabled (disabled in non-owner Private mode)
    if (
      cfg.autoReact &&
      !msg.key.fromMe &&
      msg.key.id &&
      (cfg.mode !== 'self' || isActivePairedUser)
    ) {
      const now = Date.now();
      const lastReactAt = autoReactChatCooldown.get(chatId) || 0;
      if (now - lastReactAt >= 4500) {
        autoReactChatCooldown.set(chatId, now);
        if (autoReactChatCooldown.size > 500) {
          const oldest = autoReactChatCooldown.keys().next().value;
          if (oldest) autoReactChatCooldown.delete(oldest);
        }
        const emoji = pickContextAutoReactEmoji(msg, body);
        const reactKey = msg.key;
        const reactTimer = setTimeout(() => {
          void pacedSendMessage(
            sock,
            chatId,
            {
              react: {
                text: emoji,
                key: reactKey,
              },
            },
            undefined,
            { showPresence: false, passive: true }
          ).catch(() => {});
        }, getRandomDelayMs(3000, 5000));
        reactTimer.unref?.();
      }
    }

    // Intercept outgoing or triggered voice notes for .voicechg realistic female voice conversion
    const unwrappedMsg = unwrapMessage(msg.message);
    if (unwrappedMsg?.audioMessage && hasValidMediaPayload(unwrappedMsg)) {
      const incomingMsgId = msg.key.id || '';
      const audioCtx = unwrappedMsg.audioMessage.contextInfo;
      const isAlreadyBotVoice =
        isBotGeneratedVoiceMsgId(incomingMsgId) ||
        (Boolean(msg.key.fromMe) && isReplyToConvertedVoiceSource(audioCtx?.stanzaId));

      if (!isAlreadyBotVoice) {
        const chatCandidates = new Set<string>([
          normalizeBareJid(chatId),
          chatId,
          ...(msg.key.remoteJidAlt ? [normalizeBareJid(msg.key.remoteJidAlt), msg.key.remoteJidAlt] : []),
        ]);
        if (!isGroup && sock.signalRepository?.lidMapping) {
          try {
            if (isLidUser(chatId) && sock.signalRepository.lidMapping.getPNForLID) {
              const pn = await sock.signalRepository.lidMapping.getPNForLID(normalizeBareJid(chatId));
              if (pn) chatCandidates.add(normalizeBareJid(pn));
            } else if (
              chatId.endsWith('@s.whatsapp.net') &&
              sock.signalRepository.lidMapping.getLIDForPN
            ) {
              const lid = await sock.signalRepository.lidMapping.getLIDForPN(normalizeBareJid(chatId));
              if (lid) chatCandidates.add(normalizeBareJid(lid));
            }
          } catch {
            // Ignore LID/PN lookup miss
          }
        }

        const candidateList = Array.from(chatCandidates).filter(Boolean);
        const vcStatus = vipStore.getVoiceChangerChatStatus(candidateList);
        const oneShot = msg.key.fromMe ? consumeOneShotVoiceChg(candidateList) : { matched: false };

        const lowerBody = body.toLowerCase();
        const triggerToken = (vcStatus.triggerKeyword || 'voicechg').toLowerCase();
        const hasTriggerText =
          Boolean(lowerBody) &&
          (lowerBody.includes(`.${triggerToken}`) ||
            lowerBody.includes(`#${triggerToken}`) ||
            lowerBody.split(/\s+/).includes(triggerToken) ||
            lowerBody.includes('.voicechg'));

        const shouldAutoConvertOutgoing =
          Boolean(msg.key.fromMe) &&
          (vcStatus.chatEnabled || vcStatus.globalAutoFromMe || oneShot.matched);
        const shouldTriggerExplicitly = hasTriggerText && (isActivePairedUser || isVip);

        if ((shouldAutoConvertOutgoing || shouldTriggerExplicitly) && tryLockVoiceChgMsg(incomingMsgId)) {
          try {
            if (msg.key.id) {
              void pacedSendMessage(
                sock,
                chatId,
                { react: { text: '🎙️', key: msg.key } },
                undefined,
                { showPresence: false, passive: true }
              ).catch(() => {});
            }
            const sourceAudioBuf = await downloadMessageMedia(sock, msg);
            const selectedPreset = oneShot.preset || vcStatus.effectivePreset;
            const converted = await convertVoiceNoteToFemaleVoice({
              audioBuffer: sourceAudioBuf,
              inputMimeType: unwrappedMsg.audioMessage.mimetype || 'audio/ogg; codecs=opus',
              presetName: selectedPreset,
              explicitPresetRequested: Boolean(oneShot.preset),
            });
            markVoiceChgSourceReplyHandled(incomingMsgId);
            const sent = await pacedSendMessage(
              sock,
              chatId,
              {
                audio: converted.buffer,
                mimetype: converted.mimetype,
                ptt: true,
                seconds: converted.seconds,
                ...(converted.waveform ? { waveform: converted.waveform } : {}),
              },
              { quoted: msg }
            );
            if (sent?.key?.id) {
              markBotGeneratedVoiceMsgId(sent.key.id);
            }
            if (msg.key.id) {
              void pacedSendMessage(
                sock,
                chatId,
                { react: { text: '✅', key: msg.key } },
                undefined,
                { showPresence: false, passive: true }
              ).catch(() => {});
            }
            logger.cmd(
              'voicechg',
              `Converted voice note in ${chatId} via ${converted.provider} (${converted.presetId})`
            );
            return;
          } catch (vcErr) {
            logger.error('voicechg', `Voice conversion failed: ${(vcErr as Error).message}`);
            if (msg.key.id) {
              void pacedSendMessage(
                sock,
                chatId,
                { react: { text: '❌', key: msg.key } },
                undefined,
                { showPresence: false, passive: true }
              ).catch(() => {});
            }
            await pacedSendMessage(
              sock,
              chatId,
              { text: `🎙️ Voice conversion failed: ${(vcErr as Error).message}` },
              { quoted: msg }
            ).catch(() => {});
            return;
          } finally {
            releaseVoiceChgMsg(incomingMsgId);
          }
        }
      }
    }

    const hasIncomingImage = Boolean(
      unwrappedMsg?.imageMessage &&
        hasValidMediaPayload(unwrappedMsg) &&
        !isViewOnceMediaMessage(msg.message)
    );
    const incomingAudioMsg = unwrappedMsg?.audioMessage;
    const incomingAudioId = msg.key.id || '';
    const hasIncomingAudio = Boolean(
      incomingAudioMsg &&
        hasValidMediaPayload(unwrappedMsg) &&
        !isViewOnceMediaMessage(msg.message) &&
        !isBotGeneratedVoiceMsgId(incomingAudioId) &&
        !isReplyToConvertedVoiceSource(incomingAudioMsg.contextInfo?.stanzaId) &&
        (!incomingAudioMsg.seconds || incomingAudioMsg.seconds <= 180)
    );
    if (!body && !hasIncomingImage && !hasIncomingAudio) return;

    const activePrefix = cfg.prefix;
    const supportedPrefixes = Array.from(new Set([activePrefix, '.', '/']));
    const matchedPrefix = supportedPrefixes.find((p) => body.startsWith(p));
    const withoutPrefixCandidate = matchedPrefix ? body.slice(matchedPrefix.length).trim() : '';
    const isLikelyCommandInvocation = Boolean(
      matchedPrefix && /^[a-z0-9]/i.test(withoutPrefixCandidate)
    );

    if (!msg.key.fromMe) {
      void notifyIfMentionedAfk(sock, msg, chatId, senderCandidates);
    }

    if (!isLikelyCommandInvocation) {
      if (isGroup && body) {
        recordChatMessage(chatId, senderJid, msg.pushName || `+${senderNumber}`, body);
      }
      // If the active paired user has Auto-IB-Forward enabled and posts a non-command link/text inside the Bot's own IB,
      // dispatch it automatically to all Open GCs with Anti-Delete Lock!
      if (body && !isGroup && isActivePairedUser && cfg.autoForwardIbToOpenGcs) {
        const ownBotPhone = normalizePhone(jidUserPart(sock.user?.id));
        const chatPhone = normalizePhone(jidUserPart(chatId));
        const isOwnBotInbox = Boolean(ownBotPhone && chatPhone === ownBotPhone);
        if (isOwnBotInbox && !body.startsWith('*Protected Open-GC') && !body.startsWith('Delivered to ')) {
          const result = await dispatchOpenGcProtectedPost(sock, body);
          await pacedSendMessage(
            sock,
            chatId,
            {
              text: `Delivered to *${result.sent}/${result.totalOpen}* Open Group(s) with Anti-Delete Lock.`,
            },
            { quoted: msg }
          ).catch(() => {});
          return;
        }
      }

      // Strict Chat Activation & Scope Control:
      // - In Groups: strictly reply ONLY in groups where groupCfg.aiEnabled === true.
      // - In Private IB / DMs: strictly reply ONLY when cfg.ibAssistantEnabled === true (responds to all users in IB).
      // - Unactivated groups and unactivated DMs silently ignore/drop all incoming conversational messages.
      const msgId = msg.key.id || '';
      const isBotOwnEcho =
        (msgId && (aiBotSentMsgIds.has(msgId) || isBotGeneratedVoiceMsgId(msgId))) ||
        body.startsWith('🎙️ *Fadi King') ||
        body.startsWith('🤖 *Fadi King') ||
        body.startsWith('🤖 *Group Assistant') ||
        body.startsWith('🤖 *IB Assistant') ||
        body.startsWith('Command error (') ||
        body.startsWith('Access Denied:') ||
        body.startsWith('Group Admin or Owner');

      const isNewsletterOrBroadcast =
        chatId.endsWith('@newsletter') || chatId.endsWith('@broadcast');
      const groupCfg = isGroup ? vipStore.getGroupConfig(chatId) : null;
      const isChatActivated = isGroup
        ? Boolean(groupCfg?.aiEnabled)
        : Boolean(cfg.ibAssistantEnabled);

      const shouldReplyInActivatedChat =
        isChatActivated &&
        !isNewsletterOrBroadcast &&
        !msg.key.fromMe &&
        !bannedEntry &&
        (cfg.mode !== 'self' || isActivePairedUser) &&
        !isBotOwnEcho &&
        (body.trim().length > 0 || hasIncomingImage || hasIncomingAudio);

      if (!shouldReplyInActivatedChat) {
        return;
      }

      if (assistantInFlightChats.has(chatId)) {
        return;
      }
      const now = Date.now();
      const lastReplyAt = assistantChatCooldown.get(chatId) || 0;
      if (now - lastReplyAt < 4000) {
        return;
      }
      assistantChatCooldown.set(chatId, now);
      if (assistantChatCooldown.size > 400) {
        const oldest = assistantChatCooldown.keys().next().value;
        if (oldest) assistantChatCooldown.delete(oldest);
      }

      if (!isGeminiConfigured()) {
        if (now - lastMissingGeminiWarnAt >= 60_000) {
          lastMissingGeminiWarnAt = now;
          logger.warn('assistant', `Assistant is activated in ${chatId} but GEMINI_API_KEY is not configured.`);
        }
        return;
      }

      const outputMode = cfg.jarvisOutputMode || 'both';
      const wantsTextOutput = outputMode === 'text_only' || outputMode === 'both';
      const wantsVoiceOutput = outputMode === 'voice_only' || outputMode === 'both';

      assistantInFlightChats.add(chatId);
      try {
        const startedAt = Date.now();
        if (cfg.humanDelayEnabled) {
          void sock
            .sendPresenceUpdate(
              outputMode === 'voice_only' || hasIncomingAudio ? 'recording' : 'composing',
              chatId
            )
            .catch(() => {});
        }

        const MAX_ASSISTANT_AUDIO_BYTES = 15 * 1024 * 1024;
        const botJids = await getBotJids(sock);
        const promptClean = stripBotMentionFromText(body, botJids);
        const quotedMsg = extractQuotedMessage(msg);
        const quotedText = quotedMsg ? extractBodyText(quotedMsg).trim() : '';
        let imageBuffer: Buffer | undefined;
        let imageMimeType: string | undefined;
        let audioBuffer: Buffer | undefined;
        let audioMimeType: string | undefined;

        if (
          unwrappedMsg?.imageMessage &&
          hasValidMediaPayload(unwrappedMsg) &&
          !isViewOnceMediaMessage(msg.message)
        ) {
          try {
            imageBuffer = await downloadMessageMedia(sock, msg);
            imageMimeType = unwrappedMsg.imageMessage.mimetype || 'image/jpeg';
          } catch {
            // Fall back to text-only prompt if image download fails
          }
        } else if (hasIncomingAudio && incomingAudioMsg) {
          try {
            const downloaded = await downloadMessageMedia(sock, msg);
            if (downloaded.length > 0 && downloaded.length <= MAX_ASSISTANT_AUDIO_BYTES) {
              audioBuffer = downloaded;
              audioMimeType = incomingAudioMsg.mimetype || 'audio/ogg; codecs=opus';
            } else if (downloaded.length > MAX_ASSISTANT_AUDIO_BYTES) {
              logger.warn('assistant', `Skipping oversized incoming audio in ${chatId} (${downloaded.length} bytes)`);
            }
          } catch (audioDlErr) {
            logger.warn('assistant', `Failed downloading incoming audio in ${chatId}: ${(audioDlErr as Error).message}`);
          }
        } else if (quotedMsg && !isViewOnceMediaMessage(quotedMsg)) {
          const innerQuoted = unwrapViewOnce(quotedMsg) || quotedMsg;
          if (innerQuoted?.imageMessage) {
            try {
              imageBuffer = await downloadMessageMedia(sock, {
                key: msg.key,
                message: innerQuoted,
              });
              imageMimeType = innerQuoted.imageMessage.mimetype || 'image/jpeg';
            } catch {
              // Fall back to text-only prompt if quoted image download fails
            }
          } else if (
            innerQuoted?.audioMessage &&
            (!innerQuoted.audioMessage.seconds || innerQuoted.audioMessage.seconds <= 180)
          ) {
            try {
              const downloadedQuotedAudio = await downloadMessageMedia(sock, {
                key: msg.key,
                message: innerQuoted,
              });
              if (
                downloadedQuotedAudio.length > 0 &&
                downloadedQuotedAudio.length <= MAX_ASSISTANT_AUDIO_BYTES
              ) {
                audioBuffer = downloadedQuotedAudio;
                audioMimeType = innerQuoted.audioMessage.mimetype || 'audio/ogg; codecs=opus';
              }
            } catch {
              // Fall back to text-only prompt if quoted audio download fails
            }
          }
        }

        if (!promptClean && !imageBuffer && !audioBuffer) {
          return;
        }

        const mentionCandidate = isGroup
          ? (!senderJid.endsWith('@g.us') ? senderJid : '') ||
            senderCandidates.find((c) => c && !c.endsWith('@g.us')) ||
            (senderNumber ? `${senderNumber}@s.whatsapp.net` : '')
          : '';
        const mentionJid = mentionCandidate ? normalizeBareJid(mentionCandidate) : '';
        const mentionHandle = mentionJid ? jidUserPart(mentionJid) || senderNumber : '';
        const escapedHandle = mentionHandle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

        // Check if user requested a DP, logo, or custom image
        const imageIntent = promptClean ? await detectAndParseImageIntent(promptClean) : null;

        if (imageIntent?.shouldGenerate) {
          const pngBuffer = await generateCustomVisualPng({
            kind: imageIntent.kind,
            userPrompt: promptClean,
            visualPrompt: imageIntent.visualPrompt,
            titleText: imageIntent.titleText,
            subtitleText: imageIntent.subtitleText,
            primaryColor: imageIntent.primaryColor,
            accentColor: imageIntent.accentColor,
          });

          const introText = sanitizePersonaText(imageIntent.urduIntro);
          const promoCaption = introText;
          const finalCaption =
            isGroup && mentionHandle && !new RegExp(`@${escapedHandle}\\b`).test(promoCaption)
              ? `@${mentionHandle} ${promoCaption}`
              : promoCaption;

          const voicePromise = wantsVoiceOutput
            ? synthesizeJarvisFemaleVoice(introText, { includePromo: false }).catch((voiceErr) => {
                logger.warn('assistant', `Image voice intro synthesis failed: ${(voiceErr as Error).message}`);
                return null;
              })
            : Promise.resolve(null);

          const targetDelay = getMandatoryPaceDelayMs(cfg.humanDelayMinMs, cfg.humanDelayMaxMs);
          const elapsed = Date.now() - startedAt;
          if (elapsed < targetDelay) {
            await new Promise((r) => setTimeout(r, targetDelay - elapsed));
          }

          if (wantsTextOutput) {
            const sentImg = await pacedSendMessage(
              sock,
              chatId,
              {
                image: pngBuffer,
                caption: finalCaption,
                ...(isGroup && mentionJid ? { mentions: [mentionJid] } : {}),
              },
              { quoted: msg }
            );
            if (sentImg?.key?.id) {
              rememberAiBotSentMsgId(sentImg.key.id);
            }
            if (isGroup) {
              recordChatMessage(chatId, 'bot@assistant', 'Fadi King Assistant', finalCaption);
            }
          } else {
            // voice_only mode: deliver the generated visual without text caption, plus PTT female voice note
            const sentImgOnly = await pacedSendMessage(
              sock,
              chatId,
              { image: pngBuffer },
              { quoted: msg }
            );
            if (sentImgOnly?.key?.id) {
              rememberAiBotSentMsgId(sentImgOnly.key.id);
            }
          }

          if (wantsVoiceOutput) {
            const voiceNote = await voicePromise;
            if (voiceNote && voiceNote.buffer.length > 0) {
              const sentVoice = await pacedSendMessage(
                sock,
                chatId,
                {
                  audio: voiceNote.buffer,
                  mimetype: voiceNote.mimetype,
                  ptt: true,
                  ...(voiceNote.seconds ? { seconds: voiceNote.seconds } : {}),
                  ...(voiceNote.waveform ? { waveform: voiceNote.waveform } : {}),
                },
                { quoted: msg }
              );
              if (sentVoice?.key?.id) {
                markBotGeneratedVoiceMsgId(sentVoice.key.id);
                rememberAiBotSentMsgId(sentVoice.key.id);
              }
              if (!wantsTextOutput && isGroup) {
                recordChatMessage(chatId, 'bot@assistant', 'Fadi King Assistant', '[Generated Image + Voice Reply]');
              }
            } else if (!wantsTextOutput) {
              logger.warn(
                'assistant',
                `Voice synthesis produced no audio in ${chatId} under strict voice_only mode; text caption blocked.`
              );
            }
          }

          if (cfg.humanDelayEnabled) {
            void sock.sendPresenceUpdate('paused', chatId).catch(() => {});
          }
          return;
        }

        const recentHistory = isGroup ? getRecentChatMessages(chatId, 6) : [];
        const priorHistory =
          recentHistory.length > 1
            ? recentHistory
                .slice(0, -1)
                .map((m) => `${m.senderName}: ${m.text}`)
                .join('\n')
            : '';

        const coreReply = await generateJarvisReply(promptClean, {
          senderName: msg.pushName || 'Friend',
          quotedText: quotedText || undefined,
          recentContext: priorHistory || undefined,
          imageBuffer,
          imageMimeType,
          audioBuffer,
          audioMimeType,
          isGroup,
        });

        const isAudioInput = Boolean(audioBuffer && audioBuffer.length > 0);
        const wantsVoiceForReply = wantsVoiceOutput || isAudioInput;
        const wantsTextForReply = isAudioInput ? outputMode === 'both' : wantsTextOutput;

        const promoReplyText = appendFadiKingPromoIfRelevant(coreReply, promptClean);
        const finalText =
          isGroup && mentionHandle
            ? new RegExp(`@${escapedHandle}\\b`).test(promoReplyText)
              ? promoReplyText
              : `@${mentionHandle} ${promoReplyText}`
            : promoReplyText;

        const voicePromise = wantsVoiceForReply
          ? synthesizeJarvisFemaleVoice(coreReply, { includePromo: false }).catch((voiceErr) => {
              logger.warn('assistant', `Female voice synthesis failed: ${(voiceErr as Error).message}`);
              return null;
            })
          : Promise.resolve(null);

        const targetDelay = getMandatoryPaceDelayMs(cfg.humanDelayMinMs, cfg.humanDelayMaxMs);
        const elapsed = Date.now() - startedAt;
        if (elapsed < targetDelay) {
          await new Promise((r) => setTimeout(r, targetDelay - elapsed));
        }

        if (wantsTextForReply) {
          const sentText = await sendWithTimeout(
            sock,
            chatId,
            {
              text: finalText,
              ...(isGroup && mentionJid ? { mentions: [mentionJid] } : {}),
            },
            { quoted: msg }
          );
          if (sentText?.key?.id) {
            rememberAiBotSentMsgId(sentText.key.id);
          }
          if (isGroup) {
            recordChatMessage(chatId, 'bot@assistant', 'Fadi King Assistant', finalText);
          }
        }

        if (wantsVoiceForReply) {
          const voiceNote = await voicePromise;
          if (voiceNote && voiceNote.buffer.length > 0) {
            const sentVoice = await pacedSendMessage(
              sock,
              chatId,
              {
                audio: voiceNote.buffer,
                mimetype: voiceNote.mimetype,
                ptt: true,
                ...(voiceNote.seconds ? { seconds: voiceNote.seconds } : {}),
                ...(voiceNote.waveform ? { waveform: voiceNote.waveform } : {}),
              },
              { quoted: msg }
            );
            if (sentVoice?.key?.id) {
              markBotGeneratedVoiceMsgId(sentVoice.key.id);
              rememberAiBotSentMsgId(sentVoice.key.id);
            }
            if (!wantsTextForReply && isGroup) {
              recordChatMessage(chatId, 'bot@assistant', 'Fadi King Assistant', '[Female Voice Reply]');
            }
            logger.cmd(
              'assistant',
              `Replied in ${chatId} (${isAudioInput ? 'audio-to-audio' : outputMode}: ${voiceNote.provider} voice ${voiceNote.voiceId})`
            );
          } else if (isAudioInput && outputMode === 'text_only') {
            // If incoming audio-to-audio voice synthesis fails under text_only, still deliver text response
            const sentFallbackText = await sendWithTimeout(
              sock,
              chatId,
              {
                text: finalText,
                ...(isGroup && mentionJid ? { mentions: [mentionJid] } : {}),
              },
              { quoted: msg }
            );
            if (sentFallbackText?.key?.id) {
              rememberAiBotSentMsgId(sentFallbackText.key.id);
            }
          } else if (!wantsTextForReply) {
            logger.warn(
              'assistant',
              `Voice synthesis produced no audio in ${chatId} under strict voice_only mode; text fallback blocked.`
            );
          } else {
            logger.cmd('assistant', `Replied in ${chatId} (both mode: text delivered, voice unavailable)`);
          }
        } else {
          logger.cmd('assistant', `Replied in ${chatId} (strict text_only mode)`);
        }

        if (cfg.humanDelayEnabled) {
          void sock.sendPresenceUpdate('paused', chatId).catch(() => {});
        }
      } catch (assistantErr) {
        logger.error('assistant', `Assistant auto-reply error: ${(assistantErr as Error).message}`);
        if (isTransportDisconnectError(assistantErr)) {
          onConnectionLost?.(assistantErr);
        }
      } finally {
        assistantInFlightChats.delete(chatId);
      }
      return;
    }

    // Private Mode guard: strictly the actively paired bot user ONLY
    if (cfg.mode === 'self' && !isActivePairedUser) return;
    if (!matchedPrefix) return;

    const withoutPrefix = withoutPrefixCandidate;
    if (!withoutPrefix) return;

    const parts = withoutPrefix.split(/\s+/);
    const cmdName = parts[0].toLowerCase();
    const args = parts.slice(1);
    const text = withoutPrefix.slice(cmdName.length).trim();

    const command = findCommand(cmdName);
    if (!command) return;

    if (bannedEntry) {
      const banKey = bannedEntry.number || senderNumber;
      const now = Date.now();
      if (now - (bannedNoticeCooldown.get(banKey) || 0) >= 60_000) {
        bannedNoticeCooldown.set(banKey, now);
        await sendWithTimeout(
          sock,
          chatId,
          {
            text: `🚫 *Bot Access Denied:* You are banned from using bot commands.${bannedEntry.reason ? `\n• Reason: ${bannedEntry.reason}` : ''}`,
          },
          { quoted: msg }
        ).catch((noticeErr) => {
          if (isTransportDisconnectError(noticeErr)) onConnectionLost?.(noticeErr);
        });
      }
      return;
    }

    // Permission checks: restricted owner / settings / auto-feature commands ONLY for the actively paired user
    const isRestrictedCommand = Boolean(command.paidOnly || command.ownerOnly);
    if (isRestrictedCommand && !isActivePairedUser) {
      const denyKey = `${sessionKey}:${chatId}:${senderNumber || senderJid}`;
      const now = Date.now();
      if (now - (ownerDeniedNoticeCooldown.get(denyKey) || 0) >= 15_000) {
        ownerDeniedNoticeCooldown.set(denyKey, now);
        if (ownerDeniedNoticeCooldown.size > 500) {
          const oldest = ownerDeniedNoticeCooldown.keys().next().value;
          if (oldest) ownerDeniedNoticeCooldown.delete(oldest);
        }
        await sendWithTimeout(
          sock,
          chatId,
          {
            text: `⛔ Restricted Owner Command: \`${matchedPrefix}${command.name}\` can only be executed by the user who has actively paired this bot.`,
          },
          { quoted: msg }
        ).catch((denyErr) => {
          if (isTransportDisconnectError(denyErr)) onConnectionLost?.(denyErr);
        });
      }
      return;
    }

    if (command.vipOnly && !isVip) {
      await sendWithTimeout(
        sock,
        chatId,
        { text: `VIP Required: \`${matchedPrefix}${command.name}\` is restricted to authorized VIP users.` },
        { quoted: msg }
      );
      return;
    }

    if (command.groupOnly && !isGroup) {
      await sendWithTimeout(
        sock,
        chatId,
        { text: `Group Only: \`${matchedPrefix}${command.name}\` can only be used inside WhatsApp groups.` },
        { quoted: msg }
      );
      return;
    }

    const cmdTiming = vipStore.getCommandTiming(command.name);

    // Per-user and per-group anti-spam command cooldowns
    if (!isActivePairedUser) {
      const userCooldownSec = Math.max(
        cfg.cmdCooldownSeconds,
        command.cooldownSeconds || 0,
        cmdTiming.delaySeconds || 0
      );
      const userCd = commandRateLimiter.checkCooldown(
        `cmd-user:${senderNumber}:${command.name}`,
        userCooldownSec
      );
      if (!userCd.allowed) {
        if (userCd.hitCount >= 3) {
          logger.warn(
            'safetyGuard',
            `Command flood warning: +${senderNumber} repeatedly hit cooldown on ${matchedPrefix}${command.name} (${userCd.hitCount}x)`
          );
        }
        await sendWithTimeout(
          sock,
          chatId,
          { text: `Slow down: wait ${userCd.retryAfterSeconds}s before running \`${matchedPrefix}${command.name}\` again.` },
          { quoted: msg }
        );
        return;
      }

      if (isGroup && cfg.groupCmdCooldownSeconds > 0) {
        const groupCd = commandRateLimiter.checkCooldown(
          `cmd-group:${chatId}`,
          cfg.groupCmdCooldownSeconds
        );
        if (!groupCd.allowed) {
          if (groupCd.hitCount >= 4) {
            logger.warn(
              'safetyGuard',
              `Group command flood warning in ${chatId} (${groupCd.hitCount} rapid triggers)`
            );
          }
          return;
        }
      }
    }

    const trackedSentKeys: Array<{
      jid: string;
      key: NonNullable<WAMessage['key']>;
    }> = [];
    const shouldAutoDelete = cmdTiming.deleteAfterSeconds > 0;
    const effectiveSock: WASocket = new Proxy(sock, {
      get(target, prop, receiver) {
        if (prop === 'sendMessage') {
          return async (
            targetJid: string,
            content: Parameters<WASocket['sendMessage']>[1],
            options?: Parameters<WASocket['sendMessage']>[2]
          ) => {
            const isMetaAction =
              content &&
              typeof content === 'object' &&
              ('react' in content || 'delete' in content || 'pin' in content);
            const sent = await pacedSendMessage(target, targetJid, content, options);
            if (!isMetaAction && sent?.key?.id) {
              rememberAiBotSentMsgId(sent.key.id);
              if (shouldAutoDelete) {
                trackedSentKeys.push({
                  jid: sent.key.remoteJid || targetJid,
                  key: sent.key,
                });
              }
            }
            return sent;
          };
        }
        if (prop === 'relayMessage') {
          return async (
            targetJid: string,
            message: Parameters<WASocket['relayMessage']>[1],
            options: Parameters<WASocket['relayMessage']>[2]
          ) => {
            const relayedId = await pacedRelayMessage(target, targetJid, message, options);
            const effectiveId = relayedId || options?.messageId;
            if (effectiveId) {
              rememberAiBotSentMsgId(effectiveId);
              if (shouldAutoDelete) {
                trackedSentKeys.push({
                  jid: targetJid,
                  key: {
                    remoteJid: targetJid,
                    fromMe: true,
                    id: effectiveId,
                  },
                });
              }
            }
            return relayedId;
          };
        }
        if (prop === 'groupParticipantsUpdate') {
          return async (
            groupId: string,
            participants: string[],
            action: Parameters<WASocket['groupParticipantsUpdate']>[2]
          ) => pacedGroupParticipantsUpdate(target, groupId, participants, action);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });

    const ctx: CommandContext = {
      sock: effectiveSock,
      msg,
      chatId,
      senderJid,
      senderCandidates,
      senderNumber,
      pushName: msg.pushName || 'WhatsApp User',
      isGroup,
      isOwner: isActivePairedUser,
      isPaid: isActivePairedUser,
      isActivePairedUser,
      isVip,
      prefix: matchedPrefix,
      commandName: command.name,
      args,
      text,
      isSimulated: false,
      reply: async (replyText: string) => {
        const sent = await effectiveSock.sendMessage(chatId, { text: replyText }, { quoted: msg });
        if (sent?.key?.id) rememberAiBotSentMsgId(sent.key.id);
      },
      sendText: async (jid: string, messageText: string) => {
        const sent = await effectiveSock.sendMessage(jid, { text: messageText });
        if (sent?.key?.id) rememberAiBotSentMsgId(sent.key.id);
      },
      getCachedMessage,
    };

    logger.cmd('messageHandler', `${matchedPrefix}${command.name} from +${senderNumber}`);
    try {
      cancelPassivePresence();
      const MAX_COMMAND_DELAY_MS = 6_000;
      const explicitDelayMs = Math.min(Math.max(0, cmdTiming.delaySeconds), 6) * 1000;
      const humanPaceMs = cfg.humanDelayEnabled
        ? getMandatoryPaceDelayMs(cfg.humanDelayMinMs, cfg.humanDelayMaxMs)
        : getMandatoryPaceDelayMs();
      const waitMs = Math.min(MAX_COMMAND_DELAY_MS, Math.max(explicitDelayMs, humanPaceMs));

      if (waitMs > 0) {
        const presenceMode =
          command.name === 'tts' || command.name === 'voicechg' ? 'recording' : 'composing';
        void sock.sendPresenceUpdate(presenceMode, chatId).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      await command.execute(ctx);
      if (waitMs > 0) {
        void sock.sendPresenceUpdate('paused', chatId).catch(() => {});
      }

      if (shouldAutoDelete && trackedSentKeys.length > 0) {
        const deduped = new Map<
          string,
          { jid: string; key: NonNullable<WAMessage['key']> }
        >();
        for (const item of trackedSentKeys) {
          if (item.key?.id) {
            deduped.set(`${item.jid}:${item.key.id}`, item);
          }
        }
        const toDelete = Array.from(deduped.values());
        if (toDelete.length > 0) {
          const timer = setTimeout(() => {
            void (async () => {
              for (const item of toDelete) {
                if (item.key.id) {
                  vipStore.removeProtectedPost(item.jid, item.key.id);
                }
                await pacedSendMessage(
                  sock,
                  item.jid,
                  { delete: item.key },
                  undefined,
                  { showPresence: false }
                ).catch(() => {});
              }
            })();
          }, cmdTiming.deleteAfterSeconds * 1000);
          if (typeof timer.unref === 'function') timer.unref();
        }
      }
    } catch (cmdErr) {
      const errText = (cmdErr as Error).message || 'Unexpected error';
      logger.error('messageHandler', `Command ${matchedPrefix}${command.name} failed: ${errText}`);
      if (isTransportDisconnectError(cmdErr)) {
        onConnectionLost?.(cmdErr);
        return;
      }
      await sendWithTimeout(
        sock,
        chatId,
        { text: `Command error (${matchedPrefix}${command.name}): ${errText}` },
        { quoted: msg }
      )
        .then((sent) => {
          if (sent?.key?.id) rememberAiBotSentMsgId(sent.key.id);
        })
        .catch((replyErr) => {
          if (isTransportDisconnectError(replyErr)) {
            onConnectionLost?.(replyErr);
          }
        });
    }
  } catch (err) {
    logger.error('messageHandler', `Unhandled command error: ${(err as Error).message}`);
    if (isTransportDisconnectError(err)) {
      onConnectionLost?.(err);
    }
  }
}

export async function executeConsoleCommand(
  rawInput: string,
  senderNumber?: string,
  options?: { fromAdminConsole?: boolean }
): Promise<{ ok: boolean; output: string; command?: string }> {
  try {
    const cfg = loadConfig();
    const trimmed = rawInput.trim();
    if (!trimmed) {
      return { ok: false, output: 'Enter a command (example: .menu or .ping).' };
    }

    const prefixes = Array.from(new Set([cfg.prefix, '.', '/']));
    const matchedPrefix = prefixes.find((p) => trimmed.startsWith(p)) || '';
    const withoutPrefix = matchedPrefix ? trimmed.slice(matchedPrefix.length).trim() : trimmed;
    const parts = withoutPrefix.split(/\s+/);
    const cmdName = parts[0].toLowerCase();
    const args = parts.slice(1);
    const text = withoutPrefix.slice(cmdName.length).trim();

    const command = findCommand(cmdName);
    if (!command) {
      return {
        ok: false,
        output: `Unknown command "${cmdName}". Type ${cfg.prefix}menu to see all supported commands.`,
      };
    }

    const effectiveNumber = normalizePhone(senderNumber || cfg.ownerNumber);
    const { getBotSnapshot } = await import('./connection.ts');
    const snap = getBotSnapshot();
    const activePairedPhones = new Set<string>();
    if (snap.status === 'connected' && snap.connectedUser?.phone) {
      const mainPhone = normalizePhone(snap.connectedUser.phone);
      if (mainPhone) activePairedPhones.add(mainPhone);
    }
    for (const sub of snap.subSessions) {
      if (sub.status === 'connected') {
        const subPhone = normalizePhone(sub.connectedUser?.phone || sub.phone);
        if (subPhone) activePairedPhones.add(subPhone);
      }
    }

    const isActivePairedUser =
      Boolean(options?.fromAdminConsole && !senderNumber) ||
      (Boolean(effectiveNumber) && activePairedPhones.has(effectiveNumber));
    const isVip = isActivePairedUser || vipStore.isVip(effectiveNumber);

    const consoleBanned = !isActivePairedUser ? vipStore.isUserBanned([effectiveNumber]) : null;
    if (consoleBanned) {
      return {
        ok: false,
        output: `Access Denied: User +${effectiveNumber} is banned from using bot commands.${consoleBanned.reason ? ` Reason: ${consoleBanned.reason}` : ''}`,
      };
    }

    if ((command.paidOnly || command.ownerOnly) && !isActivePairedUser) {
      return {
        ok: false,
        output: `Access Denied: ${command.name} can only be executed by the user who has actively paired the bot.`,
      };
    }

    const replies: string[] = [];
    const ctx: CommandContext = {
      sock: null,
      msg: null,
      chatId: `${effectiveNumber}@s.whatsapp.net`,
      senderJid: `${effectiveNumber}@s.whatsapp.net`,
      senderCandidates: [`${effectiveNumber}@s.whatsapp.net`],
      senderNumber: effectiveNumber,
      pushName: isActivePairedUser ? cfg.ownerName : 'Console Operator',
      isGroup: command.groupOnly ? true : false,
      isOwner: isActivePairedUser,
      isPaid: isActivePairedUser,
      isActivePairedUser,
      isVip,
      prefix: matchedPrefix || cfg.prefix,
      commandName: command.name,
      args,
      text,
      isSimulated: true,
      reply: async (txt: string) => {
        replies.push(txt);
      },
      sendText: async (_jid: string, txt: string) => {
        replies.push(txt);
      },
    };

    logger.cmd('console', `Executed ${ctx.prefix}${command.name} as +${effectiveNumber}`);
    const result = await command.execute(ctx);
    const output = replies.join('\n\n') || result || 'Command executed.';
    return { ok: true, output, command: command.name };
  } catch (err) {
    logger.error('console', `Console command error: ${(err as Error).message}`);
    return { ok: false, output: `Error: ${(err as Error).message}` };
  }
}

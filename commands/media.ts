import QRCode from 'qrcode';
import type { WAMessage, WAMessageKey } from '@whiskeysockets/baileys';
import { isValidPhone, loadConfig, normalizePhone } from '../config/bot.config.ts';
import {
  extractBodyText,
  extractContextInfo,
  extractRawTargetCandidates,
  getBotJids,
  getCachedGroupMetadata,
  getGroupMetadataFromCacheOnly,
  hasValidMediaPayload,
  isLidUser,
  jidUserPart,
  lookupKnownUserName,
  normalizeBareJid,
  participantMatchesAny,
  unwrapMessage,
} from '../utils/jidHelper.ts';
import { logger } from '../utils/logger.ts';
import { dispatchOpenGcPayMessage } from '../handlers/group.ts';
import {
  applyBassBoostEffect,
  cacheRecoveredViewOnceBuffer,
  clearSocketPlaceholderCacheEntry,
  convertAudioPartsToWhatsAppVoice,
  convertMediaToWebpSticker,
  convertStickerToPng,
  detectMediaType,
  downloadMessageMedia,
  extractBinaryBuffer,
  extractQuotedMessage,
  getCachedViewOnceMedia,
  getCachedViewOnceMeta,
  getUnavailableViewOnceRecord,
  inspectWebpStickerBuffer,
  isFfmpegAvailable,
  mergePayMessageInputs,
  recordUnavailableViewOnceKey,
  sanitizeMessageKeyForPdo,
  sendEncryptedPayMessage,
  sendImmediateViewOncePdo,
  synthesizeTtsVoiceNote,
  unwrapViewOnce,
  waitForViewOnceInflight,
} from '../utils/mediaHelper.ts';
import {
  extractReferencedStatusIds,
  extractStatusMediaPayload,
  extractStatusMentionTargets,
  findLatestGroupMentionAuthors,
  findStatusesForGroup,
  findStatusesForUser,
  getOrDownloadStatusBuffer,
  getStatusById,
  getStatusMentionMeta,
  isStatusMentionStubMessage,
  listActiveStatusPosters,
  type CachedStatusEntry,
} from '../utils/statusStore.ts';
import { getRecentChatMessages } from '../utils/chatHistoryStore.ts';
import {
  generateBioOptionsReply,
  generateFactCheckReply,
  generateGrammarCorrection,
  generateGroupSummary,
  generatePlayfulRoast,
  generatePoetryReply,
  isGeminiConfigured,
  resolveGeminiApiKey,
} from '../utils/geminiService.ts';
import {
  downloadSocialMedia,
  downloadYouTubePlayAudio,
  extractFirstValidUrl,
  searchYouTubeTrack,
  type SocialPlatform,
} from '../utils/socialDownloader.ts';
import { vipStore } from '../utils/vipStore.ts';
import {
  armOneShotVoiceChg,
  convertVoiceNoteToFemaleVoice,
  FEMALE_VOICE_PRESETS,
  getLastVoiceDiagnostic,
  getVoiceConversionProviderSummary,
  isElevenLabsConfigured,
  markBotGeneratedVoiceMsgId,
  markVoiceChgSourceReplyHandled,
  maskApiKeyPreview,
  resolveActiveElevenLabsVoiceId,
  resolveElevenLabsApiKey,
  resolveFemalePreset,
} from '../utils/voiceChanger.ts';
import type { BotCommand, CommandContext } from './types.ts';

function evaluateSafeMath(expr: string): number {
  const clean = expr.replace(/\s+/g, '');
  if (!/^[0-9+\-*/().%^]+$/.test(clean) || clean.length > 80) {
    throw new Error('Only numbers and +, -, *, /, %, ^, ( ) operators are allowed.');
  }
  let pos = 0;
  function peek(): string {
    return clean[pos] || '';
  }
  function parseExpr(): number {
    let val = parseTerm();
    while (peek() === '+' || peek() === '-') {
      const op = clean[pos++];
      const rhs = parseTerm();
      val = op === '+' ? val + rhs : val - rhs;
    }
    return val;
  }
  function parseTerm(): number {
    let val = parsePower();
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = clean[pos++];
      const rhs = parsePower();
      if ((op === '/' || op === '%') && rhs === 0) throw new Error('Division by zero');
      val = op === '*' ? val * rhs : op === '/' ? val / rhs : val % rhs;
    }
    return val;
  }
  function parsePower(): number {
    const base = parseFactor();
    if (peek() === '^') {
      pos++;
      return Math.pow(base, parsePower());
    }
    return base;
  }
  function parseFactor(): number {
    if (peek() === '+' || peek() === '-') {
      const sign = clean[pos++] === '-' ? -1 : 1;
      return sign * parseFactor();
    }
    if (peek() === '(') {
      pos++;
      const inner = parseExpr();
      if (clean[pos] !== ')') throw new Error('Mismatched parentheses');
      pos++;
      return inner;
    }
    const start = pos;
    while (/[0-9.]/.test(peek())) pos++;
    if (start === pos) throw new Error('Invalid expression');
    const num = Number(clean.slice(start, pos));
    if (!Number.isFinite(num)) throw new Error('Invalid number');
    return num;
  }
  const result = parseExpr();
  if (pos !== clean.length || !Number.isFinite(result)) {
    throw new Error('Invalid math expression');
  }
  return result;
}

const VIP_QUOTES = [
  'Kamyabi unhi ko milti hai jo waqt aur sabar dono ke sath mehnat karte hain.',
  'Discipline beats motivation when your goals are bigger than your excuses.',
  'Chup reh kar apni mehnat itni tez karo ke kamyabi khud shor machaye.',
  'Stay consistent, stay humble, and let your work speak louder than promises.',
  'Har mushkil waqt sirf is liye aata hai taake aap aur zyada mazboot ban sako.',
  'Protect your peace, focus on your craft, and never settle for average.',
];

async function executeSaveStatusCommand(
  ctx: CommandContext,
  groupFirst: boolean
): Promise<string> {
  const cmdLabel = groupFirst ? `${ctx.prefix}gcsave` : `${ctx.prefix}svstatus`;
  if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
    const msg = groupFirst
      ? 'Tag/reply to a group status mention card (`@ This group was mentioned`), mention `@user`, or run `.gcsave` inside a group to save the status to this chat and your IB.'
      : 'Mention `@user`, pass a phone number, or reply to a WhatsApp Status / status mention with `.svstatus` to save their status in both this chat and your IB.';
    await ctx.reply(msg);
    return msg;
  }

  const sock = ctx.sock;
  const incomingMsg = ctx.msg;
  const ctxInfo = extractContextInfo(incomingMsg.message);
  const stanzaId = ctxInfo?.stanzaId || '';
  const quotedRaw = ctxInfo?.quotedMessage;
  const quoted = extractQuotedMessage(incomingMsg);

  const ownBotPhone = normalizePhone(jidUserPart(sock.user?.id));
  const targetDm =
    incomingMsg.key?.fromMe && ownBotPhone
      ? `${ownBotPhone}@s.whatsapp.net`
      : isValidPhone(ctx.senderNumber)
        ? `${ctx.senderNumber}@s.whatsapp.net`
        : normalizeBareJid(ctx.senderJid);

  const sameAsCurrentChat =
    Boolean(targetDm) &&
    (normalizeBareJid(targetDm) === normalizeBareJid(ctx.chatId) ||
      (Boolean(jidUserPart(targetDm)) && jidUserPart(targetDm) === jidUserPart(ctx.chatId)));

  const resolveVerifiedPhone = async (jids: string[], fallbackPhone: string): Promise<string> => {
    if (isValidPhone(fallbackPhone)) return fallbackPhone;
    for (const jid of jids) {
      if (jid.endsWith('@s.whatsapp.net')) {
        const p = normalizePhone(jidUserPart(jid));
        if (isValidPhone(p)) return p;
      }
    }
    for (const jid of jids) {
      if (isLidUser(jid) && sock.signalRepository?.lidMapping?.getPNForLID) {
        try {
          const pn = await sock.signalRepository.lidMapping.getPNForLID(normalizeBareJid(jid));
          const p = normalizePhone(jidUserPart(pn));
          if (isValidPhone(p)) return p;
        } catch {
          // Ignore LID mapping miss
        }
      }
    }
    if (ctx.isGroup && jids.length > 0) {
      try {
        const meta = await getCachedGroupMetadata(sock, ctx.chatId);
        for (const participant of meta.participants) {
          if (participantMatchesAny(participant, jids)) {
            const candidate =
              participant.phoneNumber ||
              (participant.id?.endsWith('@s.whatsapp.net') ? participant.id : '');
            const p = normalizePhone(jidUserPart(candidate));
            if (isValidPhone(p)) return p;
          }
        }
      } catch {
        // Ignore group metadata lookup error
      }
    }
    return '';
  };

  const expandAuthorCandidates = async (seeds: string[]): Promise<string[]> => {
    const resolved = new Set<string>();
    for (const raw of seeds) {
      if (!raw) continue;
      const bare = normalizeBareJid(raw);
      if (!bare || bare === 'status@broadcast' || bare.endsWith('@g.us')) continue;
      resolved.add(bare);
      if (isLidUser(bare) && sock.signalRepository?.lidMapping?.getPNForLID) {
        try {
          const pn = await sock.signalRepository.lidMapping.getPNForLID(bare);
          if (pn) resolved.add(normalizeBareJid(pn));
        } catch {
          // Ignore LID mapping error
        }
      } else if (
        bare.endsWith('@s.whatsapp.net') &&
        sock.signalRepository?.lidMapping?.getLIDForPN
      ) {
        try {
          const lid = await sock.signalRepository.lidMapping.getLIDForPN(bare);
          if (lid) resolved.add(normalizeBareJid(lid));
        } catch {
          // Ignore PN mapping error
        }
      }
    }

    if (ctx.isGroup && resolved.size > 0) {
      try {
        const meta = await getCachedGroupMetadata(sock, ctx.chatId);
        for (const p of meta.participants) {
          if (participantMatchesAny(p, Array.from(resolved))) {
            if (p.id) resolved.add(normalizeBareJid(p.id));
            if (p.lid) resolved.add(normalizeBareJid(p.lid));
            if (p.phoneNumber) resolved.add(normalizeBareJid(p.phoneNumber));
          }
        }
      } catch {
        // Ignore group metadata lookup failure
      }
    }

    return Array.from(resolved);
  };

  const deliverStatusToBoth = async (
    entry: CachedStatusEntry,
    footerNote?: string
  ): Promise<void> => {
    const verifiedPhone = await resolveVerifiedPhone(entry.senderJids, entry.senderPhone);
    const phoneSuffix =
      verifiedPhone && !entry.pushName.includes(verifiedPhone) ? ` • +${verifiedPhone}` : '';

    if (entry.mediaType === 'text') {
      const textCard = [
        `*Saved Text Status* (${entry.pushName}${phoneSuffix})`,
        entry.textBody ? `\n${entry.textBody}` : '',
        footerNote ? `\n\n_${footerNote}_` : '',
      ]
        .filter(Boolean)
        .join('')
        .trim();
      await sock.sendMessage(ctx.chatId, { text: textCard }, { quoted: incomingMsg });
      if (!sameAsCurrentChat && targetDm) {
        await sock.sendMessage(targetDm, { text: textCard });
      }
      return;
    }

    const buf = await getOrDownloadStatusBuffer(sock, entry);
    if (!buf || buf.length === 0) {
      throw new Error('Status media download or decryption failed (payload may have expired).');
    }

    const header = `*Saved Status* (${entry.pushName}${phoneSuffix})`;
    const noteSuffix = footerNote ? `\n_${footerNote}_` : '';
    const caption = [header, entry.caption ? `\n${entry.caption}` : '', noteSuffix]
      .filter(Boolean)
      .join('')
      .trim();

    if (entry.mediaType === 'image') {
      await sock.sendMessage(
        ctx.chatId,
        { image: buf, mimetype: entry.mimetype || 'image/jpeg', caption },
        { quoted: incomingMsg }
      );
      if (!sameAsCurrentChat && targetDm) {
        await sock.sendMessage(targetDm, {
          image: buf,
          mimetype: entry.mimetype || 'image/jpeg',
          caption,
        });
      }
      return;
    }

    if (entry.mediaType === 'video') {
      await sock.sendMessage(
        ctx.chatId,
        { video: buf, mimetype: entry.mimetype || 'video/mp4', caption },
        { quoted: incomingMsg }
      );
      if (!sameAsCurrentChat && targetDm) {
        await sock.sendMessage(targetDm, {
          video: buf,
          mimetype: entry.mimetype || 'video/mp4',
          caption,
        });
      }
      return;
    }

    // Audio / voice status
    await sock.sendMessage(
      ctx.chatId,
      {
        audio: buf,
        mimetype: entry.mimetype || 'audio/mp4',
        ptt: entry.ptt ?? false,
        seconds: entry.seconds,
      },
      { quoted: incomingMsg }
    );
    if (caption) {
      await sock.sendMessage(ctx.chatId, { text: caption }, { quoted: incomingMsg });
    }
    if (!sameAsCurrentChat && targetDm) {
      await sock.sendMessage(targetDm, {
        audio: buf,
        mimetype: entry.mimetype || 'audio/mp4',
        ptt: entry.ptt ?? false,
        seconds: entry.seconds,
      });
      if (caption) {
        await sock.sendMessage(targetDm, { text: caption });
      }
    }
  };

  const formatDisplayTarget = (candidates: string[], fallback?: string): string => {
    const verifiedPn = candidates.find((c) => c.endsWith('@s.whatsapp.net'));
    const verifiedDigits = verifiedPn ? normalizePhone(jidUserPart(verifiedPn)) : '';
    return (
      candidates.map((c) => lookupKnownUserName(c)).find(Boolean) ||
      fallback ||
      (isValidPhone(verifiedDigits) ? `+${verifiedDigits}` : 'this contact')
    );
  };

  const wantAll = ctx.args.some((a) => a.toLowerCase() === 'all');
  const cleanedArgs = ctx.args.filter((a) => a.toLowerCase() !== 'all');
  const hasExplicitMentionOrArg = Boolean(
    ctxInfo?.mentionedJid?.length || cleanedArgs.length > 0
  );

  // Mode A: Direct reply to a status@broadcast message, group status, or status-mention notification card
  if (stanzaId && !hasExplicitMentionOrArg) {
    const mentionMeta = getStatusMentionMeta(stanzaId);
    const cachedBroadcast = ctx.getCachedMessage?.('status@broadcast', stanzaId);
    const cachedChatMsg = ctx.getCachedMessage?.(ctx.chatId, stanzaId);
    const cachedRemoteMsg = ctxInfo?.remoteJid
      ? ctx.getCachedMessage?.(ctxInfo.remoteJid, stanzaId)
      : undefined;
    const cachedReplyTarget = cachedBroadcast || cachedChatMsg || cachedRemoteMsg;

    // 1. Direct or alias hit in statusStore (covers groupStatusMentionMessage -> status@broadcast aliases)
    let storeHit = getStatusById(stanzaId);
    const refIds = Array.from(
      new Set([
        ...extractReferencedStatusIds(cachedReplyTarget?.message),
        ...extractReferencedStatusIds(quotedRaw),
        ...extractReferencedStatusIds(quoted),
      ])
    );
    if (!storeHit) {
      for (const refId of refIds) {
        const hit = getStatusById(refId);
        if (hit) {
          storeHit = hit;
          break;
        }
      }
    }

    if (storeHit && storeHit.mediaType !== 'text') {
      try {
        await deliverStatusToBoth(storeHit);
        return sameAsCurrentChat
          ? 'Status media saved in this chat.'
          : 'Status media saved in this chat and sent to your IB.';
      } catch (err) {
        const msg = `Save status failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    }

    // 2. Inline media inside replied message, cached message, or statusMentionMessageInfo.quotedStatus
    let refBroadcastMsg = cachedBroadcast;
    if (!refBroadcastMsg) {
      for (const refId of refIds) {
        const hit = ctx.getCachedMessage?.('status@broadcast', refId);
        if (hit) {
          refBroadcastMsg = hit;
          break;
        }
      }
    }
    const ctxQuotedStatus = (
      ctxInfo as { statusMentionMessageInfo?: { quotedStatus?: unknown } } | undefined
    )?.statusMentionMessageInfo?.quotedStatus as WAMessage['message'] | undefined;

    const extracted =
      extractStatusMediaPayload(refBroadcastMsg?.message) ||
      extractStatusMediaPayload(cachedReplyTarget?.message) ||
      extractStatusMediaPayload(quotedRaw) ||
      extractStatusMediaPayload(quoted) ||
      extractStatusMediaPayload(ctxQuotedStatus);

    if (extracted && hasValidMediaPayload(extracted.inner)) {
      const authorSeeds = [
        ...(mentionMeta?.senderJids || []),
        ctxInfo?.participant || '',
        (ctxInfo as { participantAlt?: string } | undefined)?.participantAlt || '',
        refBroadcastMsg?.key?.participant || '',
        refBroadcastMsg?.key?.participantAlt || '',
        cachedReplyTarget?.key?.participant || '',
        cachedReplyTarget?.key?.participantAlt || '',
      ].filter(Boolean);
      const senderJids = await expandAuthorCandidates(authorSeeds);
      const verifiedPhone = await resolveVerifiedPhone(senderJids, mentionMeta?.senderPhone || '');
      const pushName =
        mentionMeta?.pushName ||
        senderJids.map((j) => lookupKnownUserName(j)).find(Boolean) ||
        (verifiedPhone ? `+${verifiedPhone}` : 'Contact');

      const keySource = refBroadcastMsg?.key || cachedReplyTarget?.key || incomingMsg.key;
      const syntheticEntry: CachedStatusEntry = {
        id: refIds[0] || stanzaId,
        msg: { key: keySource, message: extracted.inner },
        inner: extracted.inner,
        mediaType: extracted.mediaType,
        caption: extracted.caption,
        mimetype: extracted.mimetype,
        ptt: extracted.ptt,
        seconds: extracted.seconds,
        senderJids,
        senderPhone: verifiedPhone,
        pushName,
        timestampMs: Date.now(),
      };

      try {
        await deliverStatusToBoth(syntheticEntry);
        return sameAsCurrentChat
          ? 'Status media saved in this chat.'
          : 'Status media saved in this chat and sent to your IB.';
      } catch (err) {
        const msg = `Save status failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    }

    // 3. Status-mention reply fallback: resolve the author/group from the mention card and fetch their cached status
    const isStatusOrMentionReply = Boolean(
      mentionMeta ||
        ctxInfo?.remoteJid === 'status@broadcast' ||
        isStatusMentionStubMessage(cachedReplyTarget?.message) ||
        isStatusMentionStubMessage(quotedRaw) ||
        isStatusMentionStubMessage(quoted)
    );

    const replyAuthorSeeds = Array.from(
      new Set(
        [
          ...(mentionMeta?.senderJids || []),
          ctxInfo?.participant || '',
          (ctxInfo as { participantAlt?: string } | undefined)?.participantAlt || '',
          cachedReplyTarget?.key?.participant || '',
          cachedReplyTarget?.key?.participantAlt || '',
          cachedReplyTarget?.key?.remoteJidAlt || '',
          ...extractStatusMentionTargets(cachedReplyTarget?.message),
          ...extractStatusMentionTargets(quotedRaw),
        ].filter((j) => Boolean(j) && !String(j).endsWith('@g.us') && j !== 'status@broadcast')
      )
    );

    const candidateList = await expandAuthorCandidates(replyAuthorSeeds);
    if (candidateList.length > 0) {
      let userStatuses = findStatusesForUser(candidateList);
      if (userStatuses.length === 0 && ctx.isGroup) {
        userStatuses = findStatusesForGroup(ctx.chatId, candidateList);
      }
      if (userStatuses.length > 0) {
        let chosen = userStatuses[0];
        if (!wantAll && mentionMeta?.timestampMs && userStatuses.length > 1) {
          const sortedByDelta = [...userStatuses].sort(
            (a, b) =>
              Math.abs(a.timestampMs - mentionMeta.timestampMs) -
              Math.abs(b.timestampMs - mentionMeta.timestampMs)
          );
          if (Math.abs(sortedByDelta[0].timestampMs - mentionMeta.timestampMs) <= 300_000) {
            chosen = sortedByDelta[0];
          }
        }
        const toSend = wantAll ? userStatuses.slice(0, 5) : [chosen];
        try {
          for (let i = 0; i < toSend.length; i += 1) {
            const note =
              !wantAll && userStatuses.length > 1
                ? `1 of ${userStatuses.length} cached media statuses — send ${cmdLabel} @user all to get all`
                : wantAll && toSend.length > 1
                  ? `Status ${i + 1} of ${toSend.length}`
                  : undefined;
            await deliverStatusToBoth(toSend[i], note);
          }
          return `Delivered ${toSend.length} status update(s) in chat${sameAsCurrentChat ? '' : ' and IB'}.`;
        } catch (err) {
          const msg = `Save status failed: ${(err as Error).message}`;
          await ctx.reply(msg);
          return msg;
        }
      }
    }

    // 4. Genuine text status fallback (either cached text status or non-stub broadcast text)
    if (storeHit?.mediaType === 'text' && storeHit.textBody) {
      await deliverStatusToBoth(storeHit);
      return sameAsCurrentChat
        ? 'Text status saved in this chat.'
        : 'Text status saved in this chat and sent to your IB.';
    }
    if (candidateList.length > 0) {
      const textHits = findStatusesForUser(candidateList, true).filter(
        (s) => s.mediaType === 'text' && s.textBody
      );
      if (textHits.length > 0) {
        await deliverStatusToBoth(textHits[0]);
        return sameAsCurrentChat
          ? 'Text status saved in this chat.'
          : 'Text status saved in this chat and sent to your IB.';
      }
    }

    if (
      ctxInfo?.remoteJid === 'status@broadcast' &&
      !isStatusOrMentionReply &&
      !extracted
    ) {
      const plainText = extractBodyText(cachedReplyTarget?.message || quoted || quotedRaw).trim();
      if (plainText) {
        const verifiedPhone = await resolveVerifiedPhone(candidateList, '');
        const pushName = formatDisplayTarget(candidateList, 'Contact');
        await deliverStatusToBoth({
          id: stanzaId,
          msg: incomingMsg,
          inner: cachedReplyTarget?.message || quoted || quotedRaw || {},
          mediaType: 'text',
          textBody: plainText,
          senderJids: candidateList,
          senderPhone: verifiedPhone,
          pushName,
          timestampMs: Date.now(),
        });
        return sameAsCurrentChat
          ? 'Text status saved in this chat.'
          : 'Text status saved in this chat and sent to your IB.';
      }
    }

    if (isStatusOrMentionReply || extracted) {
      const displayTarget = formatDisplayTarget(candidateList, mentionMeta?.pushName);
      const msg =
        extracted?.isViewOnce
          ? 'Unsupported View-Once status media cannot be decrypted from this reply.'
          : `No cached status media found for *${displayTarget}* yet.\n• WhatsApp only includes a preview inside a group status-mention tag when the original \`status@broadcast\` update wasn't delivered to the bot (or was posted while offline / hidden by status privacy). Ask *${displayTarget}* to view/repost the status while the bot is online, or ensure the bot number is saved in their contacts.`;
      await ctx.reply(msg);
      return msg;
    }
  }

  // Mode B: Target user via @mention, phone number, replied message's sender, group latest, or 1-on-1 DM peer
  const rawTargets = extractRawTargetCandidates(incomingMsg, cleanedArgs);

  if (rawTargets.length === 0 && !ctx.isGroup) {
    const peer = incomingMsg.key?.remoteJidAlt || ctx.chatId;
    if (peer) rawTargets.push(normalizeBareJid(peer));
  }

  // In a group with no @user/reply target, look up statuses posted in or mentioning this group
  if (rawTargets.length === 0 && ctx.isGroup) {
    let groupStatuses = findStatusesForGroup(ctx.chatId);
    if (groupStatuses.length === 0) {
      const mentionAuthors = findLatestGroupMentionAuthors(ctx.chatId);
      for (const author of mentionAuthors) {
        const expanded = await expandAuthorCandidates(author.senderJids);
        const hits = findStatusesForUser(expanded);
        if (hits.length > 0) {
          groupStatuses = hits;
          break;
        }
      }
    }
    if (groupStatuses.length === 0) {
      groupStatuses = findStatusesForGroup(ctx.chatId, undefined, true);
    }

    if (groupStatuses.length > 0) {
      const toSend = wantAll ? groupStatuses.slice(0, 5) : [groupStatuses[0]];
      try {
        for (let i = 0; i < toSend.length; i += 1) {
          const note =
            !wantAll && groupStatuses.length > 1
              ? `1 of ${groupStatuses.length} group status updates — send ${cmdLabel} all to get all`
              : wantAll && toSend.length > 1
                ? `Status ${i + 1} of ${toSend.length}`
                : undefined;
          await deliverStatusToBoth(toSend[i], note);
        }
        return `Delivered ${toSend.length} group status update(s) in chat${sameAsCurrentChat ? '' : ' and IB'}.`;
      } catch (err) {
        const msg = `Save status failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    }
  }

  if (rawTargets.length === 0) {
    const posters = listActiveStatusPosters(5);
    const activeHint =
      posters.length > 0
        ? `\n\n*Recent cached media status posters:*\n${posters
            .map((p) =>
              p.phone
                ? `• ${p.pushName} (+${p.phone}) — ${p.count} status(es)`
                : `• ${p.pushName} — ${p.count} status(es)`
            )
            .join('\n')}`
        : '';
    const msg = groupFirst
      ? `Reply/tag any group status mention card, or mention someone with \`${ctx.prefix}gcsave @user\` (or \`${ctx.prefix}gcsave 923001234567\`).${activeHint}`
      : `Mention someone, pass a phone number, or reply to a status/mention card.\nUsage: \`${ctx.prefix}svstatus @user\` or \`${ctx.prefix}svstatus 923001234567\`${activeHint}`;
    await ctx.reply(msg);
    return msg;
  }

  const candidateList = await expandAuthorCandidates(rawTargets);
  let userStatuses = findStatusesForUser(candidateList);
  if (userStatuses.length === 0 && ctx.isGroup) {
    userStatuses = findStatusesForGroup(ctx.chatId, candidateList);
  }
  if (userStatuses.length === 0) {
    userStatuses = findStatusesForUser(candidateList, true);
  }

  if (userStatuses.length === 0) {
    const displayTarget = formatDisplayTarget(candidateList);
    const msg = `No cached status found for *${displayTarget}* yet.\n• Ask them to post a status while the bot is online (and make sure the bot's number is visible in their status privacy), or reply directly to their status mention card with \`${cmdLabel}\`.`;
    await ctx.reply(msg);
    return msg;
  }

  const toSend = wantAll ? userStatuses.slice(0, 5) : [userStatuses[0]];
  try {
    for (let i = 0; i < toSend.length; i += 1) {
      const note =
        !wantAll && userStatuses.length > 1
          ? `1 of ${userStatuses.length} cached statuses — send ${cmdLabel} @user all to get all`
          : wantAll && toSend.length > 1
            ? `Status ${i + 1} of ${toSend.length}`
            : undefined;
      await deliverStatusToBoth(toSend[i], note);
    }
    return `Delivered ${toSend.length} status update(s) in chat${sameAsCurrentChat ? '' : ' and IB'}.`;
  } catch (err) {
    const msg = `Save status failed: ${(err as Error).message}`;
    await ctx.reply(msg);
    return msg;
  }
}

const recentCmdRoasts = new Set<string>();
const recentCmdRoastQueue: string[] = [];
let fallbackRoastBag: number[] = [];

function rememberCmdRoast(line: string): void {
  const key = line.trim();
  if (!key || recentCmdRoasts.has(key)) return;
  recentCmdRoasts.add(key);
  recentCmdRoastQueue.push(key);
  if (recentCmdRoastQueue.length > 60) {
    const oldest = recentCmdRoastQueue.shift();
    if (oldest) recentCmdRoasts.delete(oldest);
  }
}

function pickNextFallbackRoast(
  templates: Array<(name: string) => string>,
  targetName: string
): string {
  if (fallbackRoastBag.length === 0) {
    fallbackRoastBag = templates.map((_, idx) => idx);
    for (let i = fallbackRoastBag.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [fallbackRoastBag[i], fallbackRoastBag[j]] = [fallbackRoastBag[j], fallbackRoastBag[i]];
    }
  }
  const idx = fallbackRoastBag.pop() ?? 0;
  return templates[idx](targetName);
}

export const mediaCommands: BotCommand[] = [
  {
    name: 's',
    aliases: ['sticker', 'stiker'],
    category: 'media',
    description: 'Photo, video ya GIF par reply karke WhatsApp sticker banaye',
    usage: 's (reply or attach photo/video/GIF)',
    cooldownSeconds: 2,
    execute: async (ctx) => {
      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg = 'Reply to a photo, video, or GIF on WhatsApp with `.s` to convert it into a sticker.';
        await ctx.reply(msg);
        return msg;
      }

      const quoted = extractQuotedMessage(ctx.msg);
      const targetMsgContent = quoted || unwrapMessage(ctx.msg.message) || ctx.msg.message;
      const mediaType = detectMediaType(targetMsgContent);

      if (mediaType !== 'image' && mediaType !== 'video') {
        const msg = `Please send or reply to a photo, video, or GIF with \`${ctx.prefix}s\`.`;
        await ctx.reply(msg);
        return msg;
      }

      if (!hasValidMediaPayload(targetMsgContent)) {
        const msg = 'Media payload unavailable or expired. Resend the photo/video/GIF and reply with `.s`.';
        await ctx.reply(msg);
        return msg;
      }

      try {
        const fakeInfo: WAMessage = {
          key: ctx.msg.key,
          message: targetMsgContent,
        };
        const rawBuffer = await downloadMessageMedia(ctx.sock, fakeInfo);
        const webpBuffer = await convertMediaToWebpSticker(rawBuffer, mediaType === 'video');

        await ctx.sock.sendMessage(
          ctx.chatId,
          { sticker: webpBuffer },
          { quoted: ctx.msg }
        );
        return 'Sticker generated and sent.';
      } catch (err) {
        const msg = `Sticker failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'toimg',
    aliases: ['toimage'],
    category: 'media',
    description: 'Sticker ko normal image (PNG) mein convert kare',
    usage: 'toimg (reply to sticker)',
    cooldownSeconds: 2,
    execute: async (ctx) => {
      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg = 'Reply to a WhatsApp sticker with `.toimg` to convert it back to a PNG image.';
        await ctx.reply(msg);
        return msg;
      }

      const quoted = extractQuotedMessage(ctx.msg);
      if (detectMediaType(quoted) !== 'sticker') {
        const msg = `Reply to a sticker using \`${ctx.prefix}toimg\`.`;
        await ctx.reply(msg);
        return msg;
      }

      if (!hasValidMediaPayload(quoted)) {
        const msg = 'Sticker media data unavailable. Resend the sticker and reply with `.toimg`.';
        await ctx.reply(msg);
        return msg;
      }

      try {
        const fakeInfo: WAMessage = {
          key: ctx.msg.key,
          message: quoted,
        };
        const stickerBuf = await downloadMessageMedia(ctx.sock, fakeInfo);
        const pngBuffer = await convertStickerToPng(stickerBuf);

        await ctx.sock.sendMessage(
          ctx.chatId,
          { image: pngBuffer, caption: `Converted by ${loadConfig().botName}` },
          { quoted: ctx.msg }
        );
        return 'Sticker converted to image.';
      } catch (err) {
        const msg = `Convert failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'vv',
    aliases: ['viewonce', 'rvo'],
    category: 'media',
    description: 'View-once photo, video ya voice note ko normal viewable media mein extract kare',
    usage: 'vv (reply to view-once photo/video/voice)',
    ownerOnly: true,
    cooldownSeconds: 2,
    execute: async (ctx) => {
      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg = 'Reply to a View-Once photo, video, or voice note on WhatsApp with `.vv` to unwrap it.';
        await ctx.reply(msg);
        return msg;
      }

      const sendRecoveredMedia = async (params: {
        type: 'image' | 'video' | 'audio';
        buffer: Buffer;
        caption?: string;
        mimetype?: string;
        ptt?: boolean;
        seconds?: number;
      }) => {
        if (!params.buffer || params.buffer.length === 0) {
          throw new Error('Recovered View-Once media buffer was empty.');
        }
        const cfg = loadConfig();
        if (params.type === 'image') {
          await ctx.sock!.sendMessage(
            ctx.chatId,
            {
              image: params.buffer,
              mimetype: params.mimetype || 'image/jpeg',
              caption: params.caption || `👁️ View-Once Photo extracted by ${cfg.botName}`,
            },
            { quoted: ctx.msg! }
          );
          return;
        }
        if (params.type === 'video') {
          await ctx.sock!.sendMessage(
            ctx.chatId,
            {
              video: params.buffer,
              mimetype: params.mimetype || 'video/mp4',
              caption: params.caption || `👁️ View-Once Video extracted by ${cfg.botName}`,
            },
            { quoted: ctx.msg! }
          );
          return;
        }

        const mime = (params.mimetype || '').toLowerCase();
        const isOggOpus = mime.includes('ogg') || mime.includes('opus');
        if (!isOggOpus && (await isFfmpegAvailable())) {
          try {
            const inputExt: 'mp3' | 'wav' = mime.includes('wav') ? 'wav' : 'mp3';
            const converted = await convertAudioPartsToWhatsAppVoice([params.buffer], inputExt);
            await ctx.sock!.sendMessage(
              ctx.chatId,
              {
                audio: converted.buffer,
                mimetype: 'audio/ogg; codecs=opus',
                ptt: true,
                seconds: converted.seconds,
              },
              { quoted: ctx.msg! }
            );
            return;
          } catch {
            // Fall through to raw audio buffer send below
          }
        }

        await ctx.sock!.sendMessage(
          ctx.chatId,
          {
            audio: params.buffer,
            mimetype: params.mimetype || 'audio/ogg; codecs=opus',
            ptt: params.ptt ?? true,
            seconds: params.seconds,
          },
          { quoted: ctx.msg! }
        );
      };

      const ctxInfo = extractContextInfo(ctx.msg.message);
      const stanzaId = ctxInfo?.stanzaId || '';
      const cacheLookupId = stanzaId || ctx.msg.key?.id || '';

      // 1. Check pre-cached View-Once media buffer first (RAM + disk cache, survives restarts)
      if (cacheLookupId) {
        await waitForViewOnceInflight(cacheLookupId);
        const preCached = getCachedViewOnceMedia(ctx.chatId, cacheLookupId);
        if (preCached && preCached.buffer.length > 0) {
          await sendRecoveredMedia(preCached);
          return 'View-Once media unwrapped.';
        }
      }

      const rawQuoted = ctxInfo?.quotedMessage || null;
      const quoted = extractQuotedMessage(ctx.msg);
      let inner =
        unwrapViewOnce(rawQuoted) ||
        unwrapViewOnce(quoted) ||
        unwrapViewOnce(ctx.msg.message) ||
        quoted ||
        rawQuoted;

      const botJids = await getBotJids(ctx.sock);
      const botUserParts = new Set(botJids.map((b) => jidUserPart(b)).filter(Boolean));
      const quotedParticipant = ctxInfo?.participant || undefined;

      // Resolve quotedParticipant bidirectionally (LID <-> PN) + cached group participants
      let quotedParticipantAlt: string | undefined;
      if (quotedParticipant) {
        try {
          const barePart = normalizeBareJid(quotedParticipant);
          if (isLidUser(barePart) && ctx.sock.signalRepository?.lidMapping?.getPNForLID) {
            const pn = await ctx.sock.signalRepository.lidMapping.getPNForLID(barePart);
            if (pn) quotedParticipantAlt = normalizeBareJid(pn);
          } else if (!isLidUser(barePart) && ctx.sock.signalRepository?.lidMapping?.getLIDForPN) {
            const lid = await ctx.sock.signalRepository.lidMapping.getLIDForPN(barePart);
            if (lid) quotedParticipantAlt = normalizeBareJid(lid);
          }
        } catch {
          // Ignore LID/PN mapping errors
        }

        if (!quotedParticipantAlt && ctx.isGroup) {
          const cachedMeta = await getGroupMetadataFromCacheOnly(ctx.chatId, true);
          const matchedP = cachedMeta?.participants?.find((p) =>
            participantMatchesAny(p, [quotedParticipant])
          );
          if (matchedP) {
            const altCand = [matchedP.id, matchedP.lid, matchedP.phoneNumber]
              .filter((v): v is string => Boolean(v))
              .map((v) => normalizeBareJid(v))
              .find((v) => v !== normalizeBareJid(quotedParticipant));
            if (altCand) quotedParticipantAlt = altCand;
          }
        }
      }

      let unavailRecord = stanzaId ? getUnavailableViewOnceRecord(stanzaId) : undefined;
      const isSelfChat =
        !ctx.isGroup &&
        (botUserParts.has(jidUserPart(ctx.chatId)) ||
          Boolean(ctx.msg.key?.remoteJidAlt && botUserParts.has(jidUserPart(ctx.msg.key.remoteJidAlt))));

      const quotedFromBot = Boolean(
        unavailRecord?.cleanKey.fromMe ||
          (quotedParticipant && botUserParts.has(jidUserPart(quotedParticipant))) ||
          (quotedParticipantAlt && botUserParts.has(jidUserPart(quotedParticipantAlt))) ||
          (!quotedParticipant && isSelfChat && ctx.msg.key?.fromMe)
      );

      let sourceKey: WAMessageKey = stanzaId
        ? unavailRecord?.cleanKey || {
            remoteJid: ctx.chatId,
            fromMe: quotedFromBot,
            id: stanzaId,
            ...(quotedParticipant ? { participant: quotedParticipant } : {}),
          }
        : ctx.msg.key;

      // 2. Fallback to cached original WAMessage (RAM + remoteJidAlt + disk metadata)
      const remoteJidAlt = ctx.msg.key?.remoteJidAlt ? normalizeBareJid(ctx.msg.key.remoteJidAlt) : undefined;
      const lookupCachedInner = () => {
        if (!stanzaId) return null;
        if (ctx.getCachedMessage) {
          const ramLookups = [
            ctx.getCachedMessage(ctx.chatId, stanzaId),
            remoteJidAlt ? ctx.getCachedMessage(remoteJidAlt, stanzaId) : undefined,
            ctxInfo?.remoteJid ? ctx.getCachedMessage(ctxInfo.remoteJid, stanzaId) : undefined,
          ];
          for (const cachedOrig of ramLookups) {
            if (cachedOrig?.message) {
              const cachedInner =
                unwrapViewOnce(cachedOrig.message) || unwrapMessage(cachedOrig.message);
              if (cachedInner && hasValidMediaPayload(cachedInner)) {
                return { inner: cachedInner, key: cachedOrig.key || sourceKey };
              }
            }
          }
        }
        const diskMeta = getCachedViewOnceMeta(stanzaId);
        if (diskMeta?.message && hasValidMediaPayload(diskMeta.message)) {
          return { inner: diskMeta.message, key: diskMeta.key || sourceKey };
        }
        return null;
      };

      if ((!inner || !hasValidMediaPayload(inner)) && stanzaId) {
        const hit = lookupCachedInner();
        if (hit) {
          inner = hit.inner;
          sourceKey = hit.key;
        }
      }

      // 3. On-demand PDO placeholder resend + ON_DEMAND History Sync across PN/LID key variants
      if (
        stanzaId &&
        (!inner || !hasValidMediaPayload(unwrapViewOnce(inner) || unwrapMessage(inner) || inner)) &&
        (typeof ctx.sock.sendPeerDataOperationMessage === 'function' ||
          typeof ctx.sock.requestPlaceholderResend === 'function')
      ) {
        // Ensure unavailableViewOnceKeys tracks stanzaId even if Baileys dropped initial fanout
        recordUnavailableViewOnceKey(
          {
            ...sourceKey,
            ...(quotedParticipantAlt ? { participantAlt: quotedParticipantAlt } : {}),
            ...(remoteJidAlt ? { remoteJidAlt } : {}),
          },
          {
            timestampSec: ctx.msg.messageTimestamp ? Number(ctx.msg.messageTimestamp) : undefined,
          }
        );
        unavailRecord = getUnavailableViewOnceRecord(stanzaId);

        const pdoCandidates: WAMessageKey[] = [];
        const seenPdo = new Set<string>();
        const pushPdoKey = (k: WAMessageKey | undefined) => {
          const clean = sanitizeMessageKeyForPdo(k);
          if (!clean?.id || !clean?.remoteJid) return;
          const sig = `${clean.remoteJid}|${Boolean(clean.fromMe)}|${clean.participant || ''}`;
          if (seenPdo.has(sig)) return;
          seenPdo.add(sig);
          pdoCandidates.push(clean);
        };

        pushPdoKey(unavailRecord?.cleanKey);
        for (const alt of unavailRecord?.altKeys || []) {
          pushPdoKey(alt);
        }
        pushPdoKey({
          remoteJid: ctx.chatId,
          fromMe: quotedFromBot,
          id: stanzaId,
          ...(quotedParticipant ? { participant: quotedParticipant } : {}),
        });
        if (quotedParticipantAlt) {
          pushPdoKey({
            remoteJid: ctx.chatId,
            fromMe: quotedFromBot,
            id: stanzaId,
            participant: quotedParticipantAlt,
          });
        }
        if (remoteJidAlt) {
          pushPdoKey({
            remoteJid: remoteJidAlt,
            fromMe: quotedFromBot,
            id: stanzaId,
            ...(quotedParticipantAlt
              ? { participant: quotedParticipantAlt }
              : quotedParticipant
                ? { participant: quotedParticipant }
                : {}),
          });
        }
        if (!ctx.isGroup) {
          pushPdoKey({
            remoteJid: ctx.chatId,
            fromMe: !quotedFromBot,
            id: stanzaId,
          });
          if (remoteJidAlt) {
            pushPdoKey({
              remoteJid: remoteJidAlt,
              fromMe: !quotedFromBot,
              id: stanzaId,
            });
          }
        } else if (quotedParticipant) {
          pushPdoKey({
            remoteJid: ctx.chatId,
            fromMe: !quotedFromBot,
            id: stanzaId,
            participant: quotedParticipant,
          });
        }

        if (pdoCandidates.length > 0) {
          await clearSocketPlaceholderCacheEntry(ctx.sock, stanzaId);
          await sendImmediateViewOncePdo(ctx.sock, pdoCandidates, {
            force: true,
            maxCandidates: 4,
          });
        }

        let triedHistorySync = false;
        let triedBackupPdo = false;
        for (let attempt = 0; attempt < 24; attempt += 1) {
          await new Promise((r) => setTimeout(r, 250));
          await waitForViewOnceInflight(stanzaId);
          const preCachedAfterPdo = getCachedViewOnceMedia(ctx.chatId, stanzaId);
          if (preCachedAfterPdo && preCachedAfterPdo.buffer.length > 0) {
            await sendRecoveredMedia(preCachedAfterPdo);
            return 'View-Once media unwrapped.';
          }
          const hit = lookupCachedInner();
          if (hit) {
            inner = hit.inner;
            sourceKey = hit.key;
            break;
          }

          if (
            !triedHistorySync &&
            attempt === 2 &&
            typeof ctx.sock.fetchMessageHistory === 'function'
          ) {
            triedHistorySync = true;
            // HISTORY_SYNC_ON_DEMAND returns messages OLDER than oldestMsgKey.
            // Anchor on ctx.msg.key (.vv reply sent AFTER the View-Once message) so the
            // View-Once message itself is included in the returned window.
            const anchorKey = sanitizeMessageKeyForPdo(ctx.msg.key);
            const anchorTsSec =
              Number(ctx.msg.messageTimestamp || 0) || Math.floor(Date.now() / 1000);
            const historyTsMs = (anchorTsSec + 2) * 1000;
            if (anchorKey) {
              void ctx.sock.fetchMessageHistory(15, anchorKey, historyTsMs).catch(() => {});
              if (remoteJidAlt && remoteJidAlt !== anchorKey.remoteJid) {
                void ctx.sock
                  .fetchMessageHistory(
                    15,
                    { ...anchorKey, remoteJid: remoteJidAlt },
                    historyTsMs
                  )
                  .catch(() => {});
              }
            }
          }

          if (!triedBackupPdo && attempt === 9 && pdoCandidates.length > 0) {
            triedBackupPdo = true;
            await clearSocketPlaceholderCacheEntry(ctx.sock, stanzaId);
            const backupCandidates =
              pdoCandidates.length > 1 ? pdoCandidates.slice(1) : pdoCandidates;
            await sendImmediateViewOncePdo(ctx.sock, backupCandidates, {
              force: true,
              maxCandidates: 4,
            });
          }

          unavailRecord = getUnavailableViewOnceRecord(stanzaId);
          if (unavailRecord?.pdoStatus === 'rejected' && attempt >= 14) {
            break;
          }
        }
      }

      if (!inner) {
        const msg = `Reply to a View-Once photo, video, or voice note with \`${ctx.prefix}vv\`.`;
        await ctx.reply(msg);
        return msg;
      }

      const unwrappedInner = unwrapViewOnce(inner) || unwrapMessage(inner) || inner;
      const type = detectMediaType(unwrappedInner);
      if (type !== 'image' && type !== 'video' && type !== 'audio') {
        const msg = 'No View-Once image, video, or voice note detected in the quoted message.';
        await ctx.reply(msg);
        return msg;
      }

      const extractQuotedThumbnail = (): Buffer | undefined => {
        const layers = [
          unwrappedInner,
          unwrapViewOnce(rawQuoted),
          unwrapMessage(rawQuoted),
          rawQuoted,
          unwrapViewOnce(quoted),
          unwrapMessage(quoted),
          quoted,
        ];
        for (const layer of layers) {
          if (!layer) continue;
          const candidates = [
            layer.imageMessage?.jpegThumbnail,
            layer.videoMessage?.jpegThumbnail,
            layer.ptvMessage?.jpegThumbnail,
            layer.viewOnceMessageV2?.message?.imageMessage?.jpegThumbnail,
            layer.viewOnceMessageV2?.message?.videoMessage?.jpegThumbnail,
            layer.viewOnceMessageV2?.message?.ptvMessage?.jpegThumbnail,
            layer.viewOnceMessageV2Extension?.message?.imageMessage?.jpegThumbnail,
            layer.viewOnceMessageV2Extension?.message?.videoMessage?.jpegThumbnail,
            layer.viewOnceMessage?.message?.imageMessage?.jpegThumbnail,
            layer.viewOnceMessage?.message?.videoMessage?.jpegThumbnail,
          ];
          for (const c of candidates) {
            const buf = extractBinaryBuffer(c);
            if (buf && buf.length >= 48) return buf;
          }
        }
        return undefined;
      };

      if (!hasValidMediaPayload(unwrappedInner)) {
        const thumbBuf = extractQuotedThumbnail();
        if (thumbBuf) {
          await sendRecoveredMedia({
            type: 'image',
            buffer: thumbBuf,
            mimetype: 'image/jpeg',
            caption:
              '⚠️ View-Once preview recovered (WhatsApp withheld the full HD decryption key from linked Web sessions).',
          });
          return 'View-Once preview recovered.';
        }

        const msg = unavailRecord
          ? 'WhatsApp ne is View-Once media ki decryption key linked Web session se server par block ki hui hai (`view_once_unavailable_fanout`) aur primary phone ne resend nahi ki.'
          : 'This View-Once media key was stripped or expired before arrival (not recoverable on linked Web sessions).';
        await ctx.reply(msg);
        return msg;
      }

      try {
        const targetInfo: WAMessage = {
          key: sourceKey,
          message: unwrappedInner,
        };
        const buffer = await downloadMessageMedia(ctx.sock, targetInfo);
        const mediaMeta = {
          type,
          buffer,
          caption: unwrappedInner.imageMessage?.caption || unwrappedInner.videoMessage?.caption || undefined,
          mimetype:
            unwrappedInner.audioMessage?.mimetype ||
            unwrappedInner.videoMessage?.mimetype ||
            unwrappedInner.ptvMessage?.mimetype ||
            unwrappedInner.imageMessage?.mimetype ||
            undefined,
          ptt: unwrappedInner.audioMessage ? unwrappedInner.audioMessage.ptt !== false : undefined,
          seconds:
            unwrappedInner.audioMessage?.seconds ||
            unwrappedInner.videoMessage?.seconds ||
            unwrappedInner.ptvMessage?.seconds ||
            undefined,
        };
        if (cacheLookupId) {
          cacheRecoveredViewOnceBuffer(ctx.chatId, cacheLookupId, mediaMeta);
        }

        await sendRecoveredMedia(mediaMeta);
        return 'View-Once media unwrapped.';
      } catch (err) {
        const fallbackThumb = extractQuotedThumbnail();
        if (fallbackThumb) {
          await sendRecoveredMedia({
            type: 'image',
            buffer: fallbackThumb,
            mimetype: 'image/jpeg',
            caption:
              '⚠️ View-Once preview recovered (full media CDN expired or key withheld by WhatsApp).',
          });
          return 'View-Once preview recovered.';
        }
        const msg = `View-Once download failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'info',
    aliases: ['userinfo', 'whois'],
    category: 'media',
    description: 'User aur current chat ki basic details show kare',
    usage: 'info [@user]',
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const vip = vipStore.findVip(ctx.senderNumber);
      const isGeneralOwner = vipStore.isOwner(ctx.senderNumber);
      const role = ctx.isActivePairedUser
        ? 'Active Paired Owner'
        : isGeneralOwner
          ? 'Bot Owner (Unpaired)'
          : vip
            ? `VIP (${vip.tier.toUpperCase()})`
            : 'Standard User';
      let bio = 'Unavailable';

      if (ctx.sock && !ctx.isSimulated) {
        try {
          const statusRes = await ctx.sock.fetchStatus(ctx.senderJid);
          const statusText = Array.isArray(statusRes)
            ? (statusRes[0] as { status?: string })?.status
            : (statusRes as { status?: string } | undefined)?.status;
          if (statusText) bio = statusText;
        } catch {
          // Privacy settings may hide bio
        }
      }

      const lines = [
        `*${loadConfig().botName} — User & Chat Info*`,
        `• Name: ${ctx.pushName}`,
        `• Number: +${ctx.senderNumber}`,
        `• JID: \`${ctx.senderJid}\``,
        `• Access Role: ${role}`,
        `• Chat Type: ${ctx.isGroup ? 'Group Chat' : 'Private DM'}`,
        `• Bio: ${bio}`,
      ];
      const msg = lines.join('\n');
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'del',
    aliases: ['delete'],
    category: 'media',
    description: 'Replied message ko chat/group se delete kare',
    usage: 'del (reply to message)',
    ownerOnly: true,
    cooldownSeconds: 1,
    execute: async (ctx) => {
      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg = 'Reply to a message on WhatsApp with `.del` to delete it.';
        await ctx.reply(msg);
        return msg;
      }
      const ctxInfo = extractContextInfo(ctx.msg.message);
      if (!ctxInfo?.stanzaId) {
        const msg = `Reply to the message you want to delete with \`${ctx.prefix}del\`.`;
        await ctx.reply(msg);
        return msg;
      }
      await ctx.sock.sendMessage(ctx.chatId, {
        delete: {
          remoteJid: ctx.chatId,
          fromMe: Boolean(ctxInfo.participant === ctx.sock.user?.id),
          id: ctxInfo.stanzaId,
          participant: ctxInfo.participant || undefined,
        },
      });
      return 'Message deleted.';
    },
  },
  {
    name: 'tts',
    aliases: ['voice', 'speak', 'sayvoice'],
    category: 'media',
    description: 'Likhe hue text ya replied message ko voice note mein convert kare',
    usage: 'tts [lang] <text> (or reply to message)',
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const quoted = ctx.msg ? extractQuotedMessage(ctx.msg) : null;
      const quotedText = quoted ? extractBodyText(quoted).trim() : '';

      let langHint: string | undefined;
      let textToSpeak = ctx.text.trim();

      const firstArg = ctx.args[0]?.toLowerCase() || '';
      if (/^[a-z]{2}(-[a-z]{2})?$/.test(firstArg) && ctx.args.length >= 2) {
        langHint = firstArg;
        textToSpeak = ctx.args.slice(1).join(' ').trim();
      } else if (/^[a-z]{2}(-[a-z]{2})?$/.test(firstArg) && !ctx.args[1] && quotedText) {
        langHint = firstArg;
        textToSpeak = quotedText;
      }

      if (!textToSpeak) {
        textToSpeak = quotedText;
      }

      if (!textToSpeak) {
        const msg = `Usage: \`${ctx.prefix}tts Assalamualaikum everyone\` or \`${ctx.prefix}tts ur Salam\` (or reply to any text message).`;
        await ctx.reply(msg);
        return msg;
      }

      if (!ctx.sock || ctx.isSimulated) {
        const lang = langHint || (/[\u0600-\u06FF]/.test(textToSpeak) ? 'ur' : 'en');
        const msg = `[Simulated TTS Voice Note (${lang})]: "${textToSpeak.slice(0, 120)}"`;
        await ctx.reply(msg);
        return msg;
      }

      try {
        const voice = await synthesizeTtsVoiceNote(textToSpeak, langHint);
        await ctx.sock.sendMessage(
          ctx.chatId,
          {
            audio: voice.buffer,
            mimetype: voice.mimetype,
            ptt: voice.ptt,
            ...(typeof voice.seconds === 'number' ? { seconds: voice.seconds } : {}),
            ...(voice.waveform ? { waveform: voice.waveform } : {}),
          },
          ctx.msg ? { quoted: ctx.msg } : undefined
        );
        return `TTS voice note sent (${voice.lang}, ${voice.seconds || 1}s).`;
      } catch (err) {
        const msg = `TTS failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'svstatus',
    aliases: ['savestatus', 'statusdl', 'getstatus'],
    category: 'media',
    description:
      'Kisi ko bhi mention/number/reply karke uska WhatsApp Status media (photo/video/audio) isi chat aur aapke inbox (IB) mein save kare',
    usage: 'svstatus [@user | number | reply] [all]',
    ownerOnly: true,
    cooldownSeconds: 2,
    execute: async (ctx) => executeSaveStatusCommand(ctx, false),
  },
  {
    name: 'gcsave',
    aliases: ['gcstatussave', 'savestatusgc', 'gcstatusdl', 'statussavegc', 'gcsavestatus'],
    category: 'media',
    description:
      'Group mein lagaya ya mention kiya hua WhatsApp Status tag/reply ya @mention karke isi chat aur IB mein save kare',
    usage: 'gcsave [reply to status mention | @user | number] [all]',
    ownerOnly: true,
    cooldownSeconds: 2,
    execute: async (ctx) => executeSaveStatusCommand(ctx, true),
  },
  {
    name: 'save',
    aliases: ['vv2', 'grab', 'send'],
    category: 'media',
    description: 'Replied status, photo, video, audio ya View-Once ko aapke inbox (DM) mein bheje',
    usage: 'save (reply to status/media/view-once)',
    ownerOnly: true,
    cooldownSeconds: 2,
    execute: async (ctx) => {
      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg =
          'Reply to someone’s WhatsApp Status, photo, video, audio, or View-Once media with `.save` to download it directly to your inbox.';
        await ctx.reply(msg);
        return msg;
      }
      const ctxInfo = extractContextInfo(ctx.msg.message);
      const stanzaId = ctxInfo?.stanzaId || '';
      const ownBotPhone = normalizePhone(jidUserPart(ctx.sock.user?.id));
      const targetDm =
        ctx.msg.key?.fromMe && ownBotPhone
          ? `${ownBotPhone}@s.whatsapp.net`
          : `${ctx.senderNumber}@s.whatsapp.net`;

      if (stanzaId) {
        await waitForViewOnceInflight(stanzaId);
        const preCached = getCachedViewOnceMedia(ctx.chatId, stanzaId);
        if (preCached && preCached.buffer.length > 0) {
          if (preCached.type === 'image') {
            await ctx.sock.sendMessage(targetDm, {
              image: preCached.buffer,
              mimetype: preCached.mimetype || 'image/jpeg',
              caption: preCached.caption,
            });
          } else if (preCached.type === 'video') {
            await ctx.sock.sendMessage(targetDm, {
              video: preCached.buffer,
              mimetype: preCached.mimetype || 'video/mp4',
              caption: preCached.caption,
            });
          } else {
            await ctx.sock.sendMessage(targetDm, {
              audio: preCached.buffer,
              mimetype: preCached.mimetype || 'audio/ogg; codecs=opus',
              ptt: preCached.ptt ?? true,
              seconds: preCached.seconds,
            });
          }
          if (targetDm !== ctx.chatId) {
            await ctx.reply(`Saved ${preCached.type} to your inbox.`);
          }
          return `Saved ${preCached.type} to inbox.`;
        }
      }

      const quoted = extractQuotedMessage(ctx.msg);
      let statusHit = stanzaId ? getStatusById(stanzaId) : undefined;
      const cachedReplyTarget = stanzaId
        ? ctx.getCachedMessage?.('status@broadcast', stanzaId) ||
          ctx.getCachedMessage?.(ctx.chatId, stanzaId) ||
          (ctxInfo?.remoteJid ? ctx.getCachedMessage?.(ctxInfo.remoteJid, stanzaId) : undefined)
        : undefined;
      if (!statusHit) {
        for (const refId of [
          ...extractReferencedStatusIds(cachedReplyTarget?.message),
          ...extractReferencedStatusIds(ctxInfo?.quotedMessage),
          ...extractReferencedStatusIds(quoted),
        ]) {
          const hit = getStatusById(refId);
          if (hit) {
            statusHit = hit;
            break;
          }
        }
      }
      if (statusHit && statusHit.mediaType !== 'text') {
        try {
          const buf = await getOrDownloadStatusBuffer(ctx.sock, statusHit);
          if (!buf || buf.length === 0) {
            throw new Error('Status media payload expired or could not be downloaded.');
          }
          const senderTag = statusHit.senderPhone
            ? `${statusHit.pushName} (+${statusHit.senderPhone})`
            : statusHit.pushName;
          const caption = `*Saved Status* (${senderTag})${statusHit.caption ? `\n${statusHit.caption}` : ''}`;
          if (statusHit.mediaType === 'image') {
            await ctx.sock.sendMessage(targetDm, {
              image: buf,
              mimetype: statusHit.mimetype || 'image/jpeg',
              caption,
            });
          } else if (statusHit.mediaType === 'video') {
            await ctx.sock.sendMessage(targetDm, {
              video: buf,
              mimetype: statusHit.mimetype || 'video/mp4',
              caption,
            });
          } else {
            await ctx.sock.sendMessage(targetDm, {
              audio: buf,
              mimetype: statusHit.mimetype || 'audio/mp4',
              ptt: statusHit.ptt ?? false,
              seconds: statusHit.seconds,
            });
            await ctx.sock.sendMessage(targetDm, { text: caption });
          }
          if (targetDm !== ctx.chatId) {
            await ctx.reply(`Saved ${statusHit.mediaType} status to your inbox.`);
          }
          return `Saved ${statusHit.mediaType} status to inbox.`;
        } catch (err) {
          const msg = `Save failed: ${(err as Error).message}`;
          await ctx.reply(msg);
          return msg;
        }
      }

      const extractedQuotedStatus =
        extractStatusMediaPayload(cachedReplyTarget?.message) ||
        extractStatusMediaPayload(ctxInfo?.quotedMessage) ||
        extractStatusMediaPayload(quoted);
      let inner = extractedQuotedStatus?.inner || unwrapViewOnce(quoted) || unwrapMessage(quoted) || quoted;
      let origKey = cachedReplyTarget?.key || ctx.msg.key;

      // Check chat cache, status@broadcast cache, and disk metadata if WhatsApp stripped directPath/url
      if ((!inner || !hasValidMediaPayload(inner)) && stanzaId) {
        const cacheLookups = ctx.getCachedMessage
          ? [
              ctx.getCachedMessage(ctx.chatId, stanzaId),
              ctx.getCachedMessage('status@broadcast', stanzaId),
              ctxInfo?.remoteJid ? ctx.getCachedMessage(ctxInfo.remoteJid, stanzaId) : undefined,
            ]
          : [];
        for (const cachedOrig of cacheLookups) {
          if (cachedOrig?.message) {
            const cachedStatusMedia = extractStatusMediaPayload(cachedOrig.message);
            const cachedInner =
              cachedStatusMedia?.inner ||
              unwrapViewOnce(cachedOrig.message) ||
              unwrapMessage(cachedOrig.message);
            if (cachedInner && (hasValidMediaPayload(cachedInner) || !inner)) {
              inner = cachedInner;
              origKey = cachedOrig.key || origKey;
              if (hasValidMediaPayload(cachedInner)) break;
            }
          }
        }
        if (!inner || !hasValidMediaPayload(inner)) {
          const diskMeta = getCachedViewOnceMeta(stanzaId);
          if (diskMeta?.message && hasValidMediaPayload(diskMeta.message)) {
            inner = diskMeta.message;
            origKey = diskMeta.key || origKey;
          }
        }
      }

      // If replying to a status-mention stub without inline media, look up the author's cached status
      if ((!inner || !hasValidMediaPayload(inner)) && stanzaId) {
        const mentionMeta = getStatusMentionMeta(stanzaId);
        const isMentionReply =
          Boolean(mentionMeta) ||
          ctxInfo?.remoteJid === 'status@broadcast' ||
          isStatusMentionStubMessage(cachedReplyTarget?.message) ||
          isStatusMentionStubMessage(ctxInfo?.quotedMessage);
        if (isMentionReply) {
          const authorCandidates = new Set<string>([
            ...(mentionMeta?.senderJids || []),
            ...(ctxInfo?.participant ? [normalizeBareJid(ctxInfo.participant)] : []),
            ...(cachedReplyTarget?.key?.participant
              ? [normalizeBareJid(cachedReplyTarget.key.participant)]
              : []),
          ]);
          for (const raw of Array.from(authorCandidates)) {
            if (isLidUser(raw) && ctx.sock.signalRepository?.lidMapping?.getPNForLID) {
              const pn = await ctx.sock.signalRepository.lidMapping.getPNForLID(raw).catch(() => null);
              if (pn) authorCandidates.add(normalizeBareJid(pn));
            }
          }
          const hits = findStatusesForUser(Array.from(authorCandidates));
          const fallbackEntry = hits[0] || (ctx.isGroup ? findStatusesForGroup(ctx.chatId, Array.from(authorCandidates))[0] : undefined);
          if (fallbackEntry) {
            const buf = await getOrDownloadStatusBuffer(ctx.sock, fallbackEntry).catch(() => null);
            if (buf && buf.length > 0) {
              const senderTag = fallbackEntry.senderPhone
                ? `${fallbackEntry.pushName} (+${fallbackEntry.senderPhone})`
                : fallbackEntry.pushName;
              const caption = `*Saved Status* (${senderTag})${fallbackEntry.caption ? `\n${fallbackEntry.caption}` : ''}`;
              if (fallbackEntry.mediaType === 'image') {
                await ctx.sock.sendMessage(targetDm, { image: buf, mimetype: fallbackEntry.mimetype || 'image/jpeg', caption });
              } else if (fallbackEntry.mediaType === 'video') {
                await ctx.sock.sendMessage(targetDm, { video: buf, mimetype: fallbackEntry.mimetype || 'video/mp4', caption });
              } else {
                await ctx.sock.sendMessage(targetDm, { audio: buf, mimetype: fallbackEntry.mimetype || 'audio/mp4', ptt: fallbackEntry.ptt ?? false, seconds: fallbackEntry.seconds });
                await ctx.sock.sendMessage(targetDm, { text: caption });
              }
              if (targetDm !== ctx.chatId) {
                await ctx.reply(`Saved ${fallbackEntry.mediaType} status to your inbox.`);
              }
              return `Saved ${fallbackEntry.mediaType} status to inbox.`;
            }
          }
        }
      }

      if (!inner) {
        const msg = `Reply to a WhatsApp Status, photo, video, audio, or View-Once with \`${ctx.prefix}save\` (or use \`${ctx.prefix}svstatus @user\`).`;
        await ctx.reply(msg);
        return msg;
      }

      const type = detectMediaType(inner);
      if (type !== 'image' && type !== 'video' && type !== 'audio') {
        logger.info('save', `Ignored text-only or non-media target (${stanzaId || 'no-id'}).`);
        const msg = `Text-only messages/statuses are ignored. Reply to a status photo/video/audio or View-Once media with \`${ctx.prefix}save\`.`;
        await ctx.reply(msg);
        return msg;
      }

      if (!hasValidMediaPayload(inner)) {
        logger.info('save', `Ignored unsupported/unavailable media payload (${stanzaId || 'no-id'}).`);
        const msg =
          'Media payload expired or unavailable in cache (unsupported View-Once or stripped media key).';
        await ctx.reply(msg);
        return msg;
      }

      try {
        const buf = await downloadMessageMedia(ctx.sock, { key: origKey, message: inner } as WAMessage);
        const caption =
          type === 'image'
            ? inner.imageMessage?.caption || undefined
            : type === 'video'
              ? inner.videoMessage?.caption || undefined
              : undefined;

        if (type === 'image') {
          await ctx.sock.sendMessage(targetDm, { image: buf, caption });
        } else if (type === 'video') {
          await ctx.sock.sendMessage(targetDm, { video: buf, caption });
        } else {
          await ctx.sock.sendMessage(targetDm, { audio: buf, mimetype: 'audio/mp4' });
        }

        if (targetDm !== ctx.chatId) {
          await ctx.reply(`Saved ${type} to your inbox.`);
        }
        return `Saved ${type} to inbox.`;
      } catch (err) {
        const msg = `Save failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'qr',
    aliases: ['qrcode'],
    category: 'media',
    description: 'Kisi bhi text ya link ka scannable QR code image banaye',
    usage: 'qr <text or url>',
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const payload = ctx.text.trim();
      if (!payload) {
        const msg = `Usage: \`${ctx.prefix}qr https://example.com\``;
        await ctx.reply(msg);
        return msg;
      }
      if (!ctx.sock || ctx.isSimulated) {
        const msg = `[Simulated QR Image] Generated QR for: ${payload}`;
        await ctx.reply(msg);
        return msg;
      }
      const buf = await QRCode.toBuffer(payload, { width: 512, margin: 2 });
      await ctx.sock.sendMessage(ctx.chatId, { image: buf }, ctx.msg ? { quoted: ctx.msg } : undefined);
      return 'QR image generated.';
    },
  },
  {
    name: 'calc',
    aliases: ['math'],
    category: 'media',
    description: 'Fast calculator (+, -, *, /, %, ^)',
    usage: 'calc <expression>',
    cooldownSeconds: 1,
    execute: async (ctx) => {
      const expr = ctx.text.trim();
      if (!expr) {
        const msg = `Usage: \`${ctx.prefix}calc (25 * 4) + 18\``;
        await ctx.reply(msg);
        return msg;
      }
      try {
        const result = evaluateSafeMath(expr);
        const msg = `*Result:* \`${expr}\` = *${result}*`;
        await ctx.reply(msg);
        return msg;
      } catch (err) {
        const msg = `Calc error: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'say',
    aliases: ['echo'],
    category: 'media',
    description: 'Bot se clean message send karwaye',
    usage: 'say <text>',
    cooldownSeconds: 1,
    execute: async (ctx) => {
      const msg = ctx.text.trim();
      if (!msg) {
        const usage = `Usage: \`${ctx.prefix}say Hello everyone!\``;
        await ctx.reply(usage);
        return usage;
      }
      if (ctx.sock && !ctx.isSimulated) {
        await ctx.sock.sendMessage(ctx.chatId, { text: msg });
        return msg;
      }
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'quote',
    aliases: ['shayari', 'motivate'],
    category: 'media',
    description: 'VIP motivational ya status quote bheje',
    usage: 'quote',
    cooldownSeconds: 1,
    execute: async (ctx) => {
      const pick = VIP_QUOTES[Math.floor(Math.random() * VIP_QUOTES.length)];
      const msg = `*"${pick}"*\n— _${loadConfig().botName}_`;
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'tr',
    aliases: ['translate'],
    category: 'media',
    description: 'Text ya replied message ko kisi bhi language mein translate kare',
    usage: 'tr <lang> <text> (e.g. .tr ur Hello)',
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const quoted = ctx.msg ? extractQuotedMessage(ctx.msg) : null;
      const quotedText = quoted ? extractBodyText(quoted).trim() : '';

      const firstArg = ctx.args[0]?.toLowerCase() || '';
      const hasLang = /^[a-z]{2}(-[a-z]{2})?$/.test(firstArg);
      const targetLang = hasLang ? firstArg : 'ur';
      const sourceText = hasLang ? ctx.args.slice(1).join(' ').trim() || quotedText : ctx.text.trim() || quotedText;

      if (!sourceText) {
        const msg = `Usage: \`${ctx.prefix}tr ur Hello how are you\` or reply to any message with \`${ctx.prefix}tr en\`.`;
        await ctx.reply(msg);
        return msg;
      }

      try {
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(
          targetLang
        )}&dt=t&q=${encodeURIComponent(sourceText.slice(0, 1200))}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!res.ok) throw new Error(`Translate HTTP ${res.status}`);
        const data = (await res.json()) as unknown[][];
        const translated = Array.isArray(data?.[0])
          ? (data[0] as unknown[][]).map((chunk) => String(chunk?.[0] || '')).join('')
          : '';
        if (!translated) throw new Error('Empty translation received');
        const msg = `*Translated (${targetLang.toUpperCase()}):*\n${translated}`;
        await ctx.reply(msg);
        return msg;
      } catch (err) {
        const msg = `Translate failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'weather',
    aliases: ['mausam'],
    category: 'media',
    description: 'Kisi bhi city ka live weather aur temperature bataye',
    usage: 'weather <city>',
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const city = ctx.text.trim();
      if (!city) {
        const msg = `Usage: \`${ctx.prefix}weather Lahore\``;
        await ctx.reply(msg);
        return msg;
      }
      try {
        const res = await fetch(`https://wttr.in/${encodeURIComponent(city)}?format=j1`, {
          headers: { 'User-Agent': 'curl/8.0' },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) throw new Error(`Weather API HTTP ${res.status}`);
        const json = (await res.json()) as {
          current_condition?: Array<{
            temp_C?: string;
            FeelsLikeC?: string;
            humidity?: string;
            windspeedKmph?: string;
            weatherDesc?: Array<{ value?: string }>;
          }>;
          nearest_area?: Array<{ areaName?: Array<{ value?: string }>; country?: Array<{ value?: string }> }>;
        };
        const cur = json.current_condition?.[0];
        if (!cur) throw new Error('City not found');
        const area = json.nearest_area?.[0]?.areaName?.[0]?.value || city;
        const country = json.nearest_area?.[0]?.country?.[0]?.value || '';
        const cond = cur.weatherDesc?.[0]?.value || 'Clear';
        const msg = [
          `*Weather — ${area}${country ? `, ${country}` : ''}*`,
          `• Condition: ${cond}`,
          `• Temp: ${cur.temp_C}°C (Feels like ${cur.FeelsLikeC}°C)`,
          `• Humidity: ${cur.humidity}% | Wind: ${cur.windspeedKmph} km/h`,
        ].join('\n');
        await ctx.reply(msg);
        return msg;
      } catch (err) {
        const msg = `Weather lookup failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'wa',
    aliases: ['checkwa', 'wame'],
    category: 'media',
    description: 'Phone number WhatsApp par active hai ya nahi check kare + direct chat link de',
    usage: 'wa <number>',
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const num = normalizePhone(ctx.args[0] || '');
      if (!isValidPhone(num)) {
        const msg = `Usage: \`${ctx.prefix}wa 923001234567\``;
        await ctx.reply(msg);
        return msg;
      }
      if (!ctx.sock || ctx.isSimulated) {
        const msg = `[Simulated WA Check] Direct link: https://wa.me/${num}`;
        await ctx.reply(msg);
        return msg;
      }
      try {
        const res = await ctx.sock.onWhatsApp(`${num}@s.whatsapp.net`);
        const exists = Boolean(res?.[0]?.exists);
        const msg = exists
          ? `*WhatsApp Active*\n• Number: +${num}\n• Direct Link: https://wa.me/${num}`
          : `*Not Registered:* +${num} does not appear on WhatsApp.`;
        await ctx.reply(msg);
        return msg;
      } catch (err) {
        const msg = `Check failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'savedp',
    aliases: ['dpsave', 'getdp', 'pp', 'getpp', 'dp'],
    category: 'media',
    description: 'Mention, reply ya ID se kisi ki bhi profile photo isi chat mein send kare (.savedp)',
    usage: 'savedp (@user / ID / number / reply)',
    ownerOnly: true,
    cooldownSeconds: 2,
    execute: async (ctx) => {
      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg =
          'Mention, reply, or pass a user ID/number with `.savedp` (or `.dpsave`) on WhatsApp to send their profile DP here.';
        await ctx.reply(msg);
        return msg;
      }

      const candidates = extractRawTargetCandidates(ctx.msg, ctx.args);
      if (candidates.length === 0 && !ctx.isGroup) {
        const peer = ctx.msg.key?.remoteJidAlt || ctx.chatId;
        if (peer) candidates.push(normalizeBareJid(peer));
      }
      if (candidates.length === 0) {
        const msg = `Mention a user, reply to their message, or pass an ID/number.\nUsage: \`${ctx.prefix}savedp @user\` or \`${ctx.prefix}savedp 923001234567\``;
        await ctx.reply(msg);
        return msg;
      }

      let targetJid = normalizeBareJid(candidates[0]);
      if (isLidUser(targetJid) && ctx.sock.signalRepository?.lidMapping?.getPNForLID) {
        try {
          const pn = await ctx.sock.signalRepository.lidMapping.getPNForLID(targetJid);
          if (pn) targetJid = normalizeBareJid(pn);
        } catch {
          // Keep original JID if LID lookup unavailable
        }
      }

      try {
        let ppUrl: string | undefined;
        try {
          ppUrl = await ctx.sock.profilePictureUrl(targetJid, 'image');
        } catch {
          ppUrl = undefined;
        }
        if (!ppUrl) {
          ppUrl = await ctx.sock.profilePictureUrl(targetJid, 'preview').catch(() => undefined);
        }

        if (!ppUrl) {
          const msg = `Profile photo is hidden or unavailable for +${jidUserPart(targetJid)}.`;
          await ctx.reply(msg);
          return msg;
        }
        const res = await fetch(ppUrl, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) {
          throw new Error(`Failed fetching profile photo (HTTP ${res.status})`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        const targetLabel = jidUserPart(targetJid);
        await ctx.sock.sendMessage(
          ctx.chatId,
          {
            image: buf,
            caption: `*Profile DP*\n• User: +${targetLabel}`,
          },
          { quoted: ctx.msg }
        );
        return `Sent profile DP of +${targetLabel} in chat.`;
      } catch (err) {
        const errMsg = (err as Error).message || 'Profile photo hidden or unavailable.';
        const msg = /item-not-found|401|404/i.test(errMsg)
          ? `Could not fetch DP for +${jidUserPart(targetJid)} (privacy hidden or no DP set).`
          : `Savedp failed: ${errMsg}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'vcf',
    aliases: ['contactsave', 'savecontact', 'vcard'],
    category: 'media',
    description: 'Replied/mentioned member ka contact vCard banaye taaki owner number save kar sake',
    usage: 'vcf [@user | phone | reply] [Optional Custom Name]',
    ownerOnly: true,
    cooldownSeconds: 3,
    execute: async (ctx) => {
      const candidates = extractRawTargetCandidates(ctx.msg, ctx.args);
      let targetJid = candidates[0] || (!ctx.isGroup ? ctx.chatId : '');

      if (!targetJid) {
        const msg = `Reply to a member's message, mention \`@user\`, or pass a phone number with \`${ctx.prefix}vcf\`.`;
        await ctx.reply(msg);
        return msg;
      }

      let resolvedJid = normalizeBareJid(targetJid);
      if (isLidUser(resolvedJid) && ctx.sock?.signalRepository?.lidMapping?.getPNForLID) {
        try {
          const pn = await ctx.sock.signalRepository.lidMapping.getPNForLID(resolvedJid);
          if (pn) resolvedJid = normalizeBareJid(pn);
        } catch {
          // Keep original JID if LID lookup unavailable
        }
      }

      const cleanPhone = normalizePhone(jidUserPart(resolvedJid));
      if (!isValidPhone(cleanPhone)) {
        const msg = 'Could not resolve a valid phone number for that user (WhatsApp privacy LID hidden).';
        await ctx.reply(msg);
        return msg;
      }

      // Allow owner/user to specify a custom name after mention/number, else use known WhatsApp name
      const customName = ctx.args
        .filter((a) => !a.startsWith('@') && !/^\+?\d{7,15}$/.test(a))
        .join(' ')
        .trim();
      const displayName =
        customName ||
        lookupKnownUserName(resolvedJid) ||
        lookupKnownUserName(targetJid) ||
        `+${cleanPhone}`;

      const safeVcardName = displayName.replace(/[\r\n;]/g, ' ').trim();
      const vcard = [
        'BEGIN:VCARD',
        'VERSION:3.0',
        `FN:${safeVcardName}`,
        `TEL;type=CELL;type=VOICE;waid=${cleanPhone}:+${cleanPhone}`,
        'END:VCARD',
      ].join('\n');

      if (!ctx.sock || ctx.isSimulated) {
        const msg = `📱 *Contact Card Generated*\n• Name: *${safeVcardName}*\n• Number: +${cleanPhone}`;
        await ctx.reply(msg);
        return msg;
      }

      await ctx.sock.sendMessage(
        ctx.chatId,
        {
          contacts: {
            displayName: safeVcardName,
            contacts: [{ vcard }],
          },
        },
        { quoted: ctx.msg ?? undefined }
      );
      return `Sent vCard contact for ${safeVcardName} (+${cleanPhone}).`;
    },
  },
  {
    name: 'roast',
    aliases: ['burn', 'tease'],
    category: 'media',
    description: 'Mentioned ya replied user ko har baar naya aur alag funny roast kare (no repeat)',
    usage: 'roast [@user | name | reply]',
    cooldownSeconds: 4,
    execute: async (ctx) => {
      const targets = extractRawTargetCandidates(ctx.msg, ctx.args);
      const targetJid = targets[0] || '';
      const cleanedArgs = ctx.args.filter((a) => !a.startsWith('@') && !/^\+?\d{7,15}$/.test(a));
      const targetNum = targetJid ? jidUserPart(targetJid) : '';
      const targetName =
        (targetJid ? lookupKnownUserName(targetJid) : '') ||
        cleanedArgs.join(' ').trim() ||
        (targetNum ? `+${targetNum}` : ctx.pushName || 'Dost');

      const roastTemplates: Array<(n: string) => string> = [
        (n) => `${n}, aapka "bas 5 minute mein nikal raha hoon" sun kar Google Maps bhi time zone badal leta hai! 🗺️😂`,
        (n) => `${n}, subah ka alarm bhi aapko dekh kar bolta hai "rehne de bhai, kal se gym pakka"! 🏋️‍♂️😅`,
        (n) => `${n}, aapki battery hamesha 2% par hoti hai par confidence bilkul 100% Full Charge! 🔋😎`,
        (n) => `${n}, online shopping cart mein 18 cheezein daal kar app band karne ka Olympic gold medal aapke naam hai! 🛒🤣`,
        (n) => `${n}, jab aap "typing..." likh kar 4 minute baad sirf "hmm" bhejte ho, toh keyboard bhi sharma jata hai! ⌨️💀`,
        (n) => `${n}, aapka Monday wala diet plan abhi tak pichle saal ke Monday ka wait kar raha hai! 🍕😂`,
        (n) => `${n}, gully cricket mein 0 par out ho kar bolna "yeh toh trial ball thi" sirf aapki specialty hai! 🏏😜`,
        (n) => `${n}, aapke phone ki gallery mein 9 hazaar screenshots hain aur unmein se ek bhi kaam ka nahi! 📸🤣`,
        (n) => `${n}, aap 4 minute ka voice note bhejte ho aur uska matlab sirf "haan theek hai" hota hai! 🎙️😵`,
        (n) => `${n}, selfie mein 9 filters lagane ke baad caption "No filter, natural glow" likhna koi aapse seekhe! ✨😂`,
        (n) => `${n}, fridge khol kar 5 baar dekhna jaise andar khud biryani ban kar ready ho rahi ho — full aapki aadat! 🍲😅`,
        (n) => `${n}, exam se ek raat pehle poora syllabus khatam karne ki koshish aur 4 cup chai — legendary combination! ☕📚`,
        (n) => `${n}, jab chai ka bill aata hai toh aapka haath jeb mein nahi, seedha washroom ki taraf jata hai! 💸🤣`,
        (n) => `${n}, PUBG/FreeFire mein khud zone se bahar mar kar bolna "bhai ping high ho gaya tha"! 🎮😂`,
        (n) => `${n}, aapka dimagh Google Chrome jaisa hai — 27 tabs khule hain aur pata hi nahi awaz kahan se aa rahi! 🧠🔥`,
        (n) => `${n}, itne DP aur bio change karte ho ke WhatsApp server bhi puchta hai "nayi id banani hai kya?" 🖼️😅`,
        (n) => `${n}, aapki driving skill aisi hai ke gali mein log pehle hi bike side par laga lete hain! 🛵🤣`,
        (n) => `${n}, har shop ke sheeshe aur car ke side-mirror mein baal set karne ka world record aapke paas hai! 🪞😎`,
        (n) => `${n}, group mein poora din gayab aur jahan koi lafda ya giveaway shuru ho — sabse pehle "kya scene hai?" 👀😂`,
        (n) => `${n}, raat 3 baje itni gehri baatein karte ho ke lagta hai abhi PhD complete karoge, aur subah 12 baje uthte ho! 🌙🤣`,
        (n) => `${n}, GPS laga kar bhi apne hi mohalle mein galat turn lene ka talent har kisi mein nahi hota! 🧭😜`,
        (n) => `${n}, khud din bhar reels scroll karte ho aur status lagate ho "Busy with goals & hustle"! 📱🔥`,
        (n) => `${n}, aapki yaadasht itni tez hai ke kamre mein ja kar khud bhool jate ho lene kya aaye the! 🤦‍♂️😂`,
        (n) => `${n}, sabko pyar aur career ki advice dete ho jabke khud ka charger bhi udhaar par chal raha hai! 🔌😅`,
        (n) => `${n}, aapka "kal se jaldi sounga" Netflix ke agle episode ke aage har roz haar jata hai! 🎬🤣`,
        (n) => `${n}, jab biryani mein elaichi aa jaye toh aapka chehra kisi drama serial ke climax jaisa ho jata hai! 🍚😭`,
        (n) => `${n}, group photo mein peeche khade ho kar bhi aisa pose dete ho jaise poori film ke hero aap hi ho! 🕺😂`,
        (n) => `${n}, itne memes save karte ho ke lagta hai NASA se zyada storage sirf aapke WhatsApp folder mein hai! 💾🤣`,
        (n) => `${n}, aapke "acha suno" ke baad jo kahani aati hai usmein kam se kam 3 seasons aur 12 characters hote hain! 🎭😜`,
        (n) => `${n}, barish hote hi aapka pehla khayal kaam ka nahi, pakodon aur samoson ka hota hai! 🌧️🥟`,
        (n) => `${n}, aap message seen kar ke 5 ghante baad reply karte ho: "yaar notification nahi aayi"! 🔕😂`,
        (n) => `${n}, aapke pass har mushkil ka ek hi solution hai: "chal chai peete hain, phir dekhte hain"! ☕😎`,
        (n) => `${n}, aap "main kisi ko nahi bataunga" bol kar 10 minute mein breaking news channel ban jate ho! 📺🤣`,
        (n) => `${n}, sardi mein nahaane ke naam par aapki himmat bhi "Try again later" bol deti hai! 🚿❄️`,
        (n) => `${n}, aapke jokes par hasne se pehle log ek second sochte hain ke hasna hai ya dua karni hai! 🤲😂`,
        (n) => `${n}, itna attitude dikhate ho jaise ghar mein AC ka remote sirf aapke control mein rehta ho! ❄️😏`,
      ];

      let roastLine = pickNextFallbackRoast(roastTemplates, targetName);
      if (isGeminiConfigured()) {
        try {
          const aiRoast = await Promise.race([
            generatePlayfulRoast(targetName),
            new Promise<string>((_, reject) =>
              setTimeout(() => reject(new Error('Roast AI timeout')), 7000)
            ),
          ]);
          if (aiRoast && !recentCmdRoasts.has(aiRoast)) {
            roastLine = aiRoast;
          }
        } catch {
          // Use non-repeating fallback deck if Gemini is slow or temporarily fails
        }
      }
      rememberCmdRoast(roastLine);

      const headerTag = targetNum ? `@${targetNum}` : `*${targetName}*`;
      const output = `🔥 ${headerTag}\n${roastLine}`;
      if (ctx.sock && !ctx.isSimulated && targetJid) {
        await ctx.sock.sendMessage(
          ctx.chatId,
          { text: output, mentions: [targetJid] },
          { quoted: ctx.msg ?? undefined }
        );
      } else {
        await ctx.reply(output);
      }
      return output;
    },
  },
  {
    name: 'factcheck',
    aliases: ['verify', 'fc'],
    category: 'media',
    description: 'AI ke zariye kisi claim ya replied message ki haqeeqat aur misinformation check kare',
    usage: 'factcheck <claim> (or reply to a message)',
    cooldownSeconds: 4,
    execute: async (ctx) => {
      const quoted = ctx.msg ? extractQuotedMessage(ctx.msg) : null;
      const quotedText = quoted ? extractBodyText(quoted).trim() : '';
      const claim = ctx.text.trim() || quotedText;

      if (!claim) {
        const msg = `Reply to a message or enter a claim.\nExample: \`${ctx.prefix}factcheck Drinking warm water cures every virus\``;
        await ctx.reply(msg);
        return msg;
      }

      try {
        const analysis = await generateFactCheckReply(claim);
        const output = `🧐 *AI Fact-Check*\n\n${analysis}`;
        await ctx.reply(output);
        return output;
      } catch (err) {
        const msg = `Fact-check failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'summarize',
    aliases: ['tldr', 'summary', 'recap'],
    category: 'media',
    description: 'Group ki recent chat history (50–100+ messages) ka concise AI summary banaye',
    usage: 'summarize [count]',
    groupOnly: true,
    cooldownSeconds: 6,
    execute: async (ctx) => {
      const requested = ctx.args[0] ? Number(ctx.args[0]) : 60;
      const count =
        Number.isFinite(requested) && requested >= 10
          ? Math.min(120, Math.floor(requested))
          : 60;

      const messages = getRecentChatMessages(ctx.chatId, count);
      if (messages.length < 3) {
        const msg = `Not enough recent messages captured in this group yet (${messages.length}/3 minimum). Send a few chat messages and try \`${ctx.prefix}summarize\` again.`;
        await ctx.reply(msg);
        return msg;
      }

      const transcript = messages
        .map((m) => `${m.senderName}: ${m.text}`)
        .join('\n');

      try {
        const summary = await generateGroupSummary(transcript, messages.length);
        const output = `📝 *Chat Summary (Last ${messages.length} messages)*\n\n${summary}`;
        await ctx.reply(output);
        return output;
      } catch (err) {
        const msg = `Summarize failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'grammar',
    aliases: ['fixgrammar', 'spellcheck'],
    category: 'media',
    description: 'Text ya replied message ki grammar, spelling aur phrasing AI se sahi kare',
    usage: 'grammar <text> (or reply to a message)',
    cooldownSeconds: 3,
    execute: async (ctx) => {
      const quoted = ctx.msg ? extractQuotedMessage(ctx.msg) : null;
      const quotedText = quoted ? extractBodyText(quoted).trim() : '';
      const input = ctx.text.trim() || quotedText;

      if (!input) {
        const msg = `Reply to a message or pass text.\nExample: \`${ctx.prefix}grammar i goes to school yesterday\``;
        await ctx.reply(msg);
        return msg;
      }

      try {
        const result = await generateGrammarCorrection(input);
        const output = `✍️ *Grammar & Phrasing Check*\n\n${result}`;
        await ctx.reply(output);
        return output;
      } catch (err) {
        const msg = `Grammar check failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'checklink',
    aliases: ['scanlink', 'urlcheck', 'safetycheck'],
    category: 'media',
    description: 'Kisi URL ke redirects trace kar ke phishing, spoofing aur safety risk check kare',
    usage: 'checklink <url> (or reply to a message containing a link)',
    cooldownSeconds: 3,
    execute: async (ctx) => {
      const quotedText = ctx.msg ? extractBodyText(extractQuotedMessage(ctx.msg) || undefined) : '';
      const rawUrl = extractFirstValidUrl(ctx.text || quotedText);
      if (!rawUrl) {
        const msg = `Provide a link or reply to a message with a link.\nExample: \`${ctx.prefix}checklink https://example.com\``;
        await ctx.reply(msg);
        return msg;
      }

      const report = await inspectUrlSafety(rawUrl);
      await ctx.reply(report);
      return report;
    },
  },
  {
    name: 'bassboost',
    aliases: ['bass', 'bb'],
    category: 'media',
    description: 'Replied audio, voice note, ya short video/audio clip par heavy bass boost effect lagaye',
    usage: 'bassboost (reply to audio, voice note, or short video)',
    cooldownSeconds: 4,
    execute: async (ctx) => {
      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg = 'Reply to an audio file, voice note, or short video clip with `.bassboost`.';
        await ctx.reply(msg);
        return msg;
      }

      const quoted = extractQuotedMessage(ctx.msg);
      const direct = unwrapMessage(ctx.msg.message);
      const targetContent =
        quoted && (detectMediaType(quoted) === 'audio' || detectMediaType(quoted) === 'video')
          ? quoted
          : direct && (detectMediaType(direct) === 'audio' || detectMediaType(direct) === 'video')
            ? direct
            : null;

      if (!targetContent) {
        const msg = `Reply to an audio file, voice note, or short video clip with \`${ctx.prefix}bassboost\`.`;
        await ctx.reply(msg);
        return msg;
      }

      if (!hasValidMediaPayload(targetContent)) {
        const msg = 'Audio/video payload unavailable or expired. Resend it and reply with `.bassboost`.';
        await ctx.reply(msg);
        return msg;
      }

      const mediaType = detectMediaType(targetContent);
      const durationSec = Number(
        targetContent.audioMessage?.seconds ||
          targetContent.videoMessage?.seconds ||
          targetContent.ptvMessage?.seconds ||
          0
      );
      if (durationSec > 480) {
        const msg = 'Clip is too long for bass boosting (maximum 8 minutes). Send or reply to a shorter clip.';
        await ctx.reply(msg);
        return msg;
      }

      try {
        const rawBuf = await downloadMessageMedia(ctx.sock, {
          key: ctx.msg.key,
          message: targetContent,
        } as WAMessage);

        if (rawBuf.length > 22 * 1024 * 1024) {
          const msg = 'Media file exceeds 22 MB limit for bass boost processing.';
          await ctx.reply(msg);
          return msg;
        }

        const boostedBuf = await applyBassBoostEffect(rawBuf, mediaType === 'video');
        await ctx.sock.sendMessage(
          ctx.chatId,
          {
            audio: boostedBuf,
            mimetype: 'audio/mpeg',
            ptt: false,
            fileName: 'FADI_KING_MD_BassBoosted.mp3',
          },
          { quoted: ctx.msg }
        );
        return 'Sent bass-boosted audio.';
      } catch (err) {
        const errText = (err as Error).message || 'Processing failed';
        const friendly = /no audio|does not contain any stream/i.test(errText)
          ? 'The replied video has no audio track to bass boost.'
          : `Bass boost failed: ${errText}`;
        await ctx.reply(friendly);
        return friendly;
      }
    },
  },
  {
    name: 'voicechg',
    aliases: ['vc', 'femalevoice', 'voicechange', 'vchg'],
    category: 'media',
    description:
      'Voice note ya audio ko realistic female voice (OGG/PTT) mein convert kare (reply, trigger, ya auto chat mode)',
    usage: 'voicechg [reply to voice note | on | off | next | global on/off | preset <name> | status]',
    cooldownSeconds: 3,
    execute: async (ctx) => {
      const cfg = loadConfig();
      const vcCfg = vipStore.getVoiceChangerConfig();
      const sub = (ctx.args[0] || '').trim().toLowerCase();
      const second = (ctx.args[1] || '').trim();
      const chatStatus = vipStore.getVoiceChangerChatStatus([
        ctx.chatId,
        ctx.msg?.key?.remoteJidAlt || '',
      ]);

      const expandVoiceChgChatJids = async (): Promise<string[]> => {
        const jids = new Set<string>();
        const addJid = (raw?: string | null) => {
          const val = String(raw || '').trim();
          if (!val) return;
          jids.add(normalizeBareJid(val) || val);
          jids.add(val);
        };
        addJid(ctx.chatId);
        addJid(ctx.msg?.key?.remoteJidAlt);
        if (!ctx.isGroup && ctx.sock?.signalRepository?.lidMapping) {
          try {
            const bare = normalizeBareJid(ctx.chatId);
            if (isLidUser(bare) && ctx.sock.signalRepository.lidMapping.getPNForLID) {
              addJid(await ctx.sock.signalRepository.lidMapping.getPNForLID(bare));
            } else if (
              bare.endsWith('@s.whatsapp.net') &&
              ctx.sock.signalRepository.lidMapping.getLIDForPN
            ) {
              addJid(await ctx.sock.signalRepository.lidMapping.getLIDForPN(bare));
            }
          } catch {
            // Ignore LID/PN lookup miss
          }
        }
        return Array.from(jids).filter(Boolean);
      };

      const handleRuntimeApiKeyCommand = async (rawTokens: string[]): Promise<string> => {
        if (!ctx.isActivePairedUser) {
          const msg = '⛔ Restricted Owner Command: Only the user who actively paired this bot can view or update API keys.';
          await ctx.reply(msg);
          return msg;
        }
        const tokens = rawTokens.map((t) => t.trim()).filter(Boolean);
        const firstTok = (tokens[0] || '').toLowerCase();

        if (tokens.length === 0 || firstTok === 'status' || firstTok === 'info') {
          const elPreview = isElevenLabsConfigured() ? maskApiKeyPreview(resolveElevenLabsApiKey()) : 'Not Set';
          let gemPreview = 'Not Set';
          if (isGeminiConfigured()) {
            try {
              gemPreview = maskApiKeyPreview(resolveGeminiApiKey());
            } catch {
              gemPreview = 'Configured';
            }
          }
          const msg = [
            `🔑 *AI Voice & Bot API Keys*`,
            `• ElevenLabs Key: \`${elPreview}\``,
            `• Gemini Key: \`${gemPreview}\``,
            `• Voice Engine: ${getVoiceConversionProviderSummary()}`,
            ``,
            `Update keys: \`${ctx.prefix}voicechg setkey <ELEVENLABS_OR_GEMINI_KEY> [SECOND_KEY]\``,
          ].join('\n');
          await ctx.reply(msg);
          return msg;
        }

        if (firstTok === 'clear' || firstTok === 'reset') {
          vipStore.setRuntimeApiKeys({ elevenLabsApiKey: null, geminiApiKey: null });
          const msg = `🔑 Cleared DB-saved API keys.\n• Active Engine: ${getVoiceConversionProviderSummary()}`;
          await ctx.reply(msg);
          return msg;
        }

        const patch: { elevenLabsApiKey?: string; geminiApiKey?: string } = {};
        const unknown: string[] = [];
        for (const tok of tokens) {
          if (tok.startsWith('sk_') && tok.length >= 20) {
            patch.elevenLabsApiKey = tok;
          } else if ((tok.startsWith('AQ.') || tok.startsWith('AIza')) && tok.length >= 20) {
            patch.geminiApiKey = tok;
          } else {
            unknown.push(tok.slice(0, 8));
          }
        }

        if (!patch.elevenLabsApiKey && !patch.geminiApiKey) {
          const msg = [
            `❌ Unrecognized API key format.`,
            `• ElevenLabs keys start with \`sk_...\``,
            `• Gemini keys start with \`AQ....\` or \`AIza...\``,
            `Usage: \`${ctx.prefix}voicechg setkey <key1> [key2]\``,
          ].join('\n');
          await ctx.reply(msg);
          return msg;
        }

        vipStore.setRuntimeApiKeys(patch);
        const updatedLines: string[] = [`✅ *API Key(s) Saved Securely on Server*`];
        if (patch.elevenLabsApiKey) {
          updatedLines.push(`• ElevenLabs: \`${maskApiKeyPreview(patch.elevenLabsApiKey)}\``);
        }
        if (patch.geminiApiKey) {
          updatedLines.push(`• Gemini AI: \`${maskApiKeyPreview(patch.geminiApiKey)}\``);
        }
        if (unknown.length > 0) {
          updatedLines.push(`• Ignored unrecognized token(s): ${unknown.length}`);
        }
        updatedLines.push(`• Active Engine: ${getVoiceConversionProviderSummary()}`);
        const msg = updatedLines.join('\n');
        await ctx.reply(msg);
        return msg;
      };

      const buildStatusMessage = (): string => {
        const activeVoiceId = resolveActiveElevenLabsVoiceId();
        const isDefaultVoice =
          !chatStatus.effectivePreset || chatStatus.effectivePreset.toLowerCase() === 'default';
        const resolved = resolveFemalePreset(chatStatus.effectivePreset);
        const activeModelLabel = isDefaultVoice
          ? `Configured Voice ID (\`${activeVoiceId}\`)`
          : resolved.customElevenLabsId
            ? `Custom Voice ID (\`${resolved.customElevenLabsId}\`)`
            : `${resolved.preset.label} (\`${resolved.preset.id}\`)`;
        const diag = getLastVoiceDiagnostic();
        const enabledChatCount = Object.values(vcCfg.enabledChats).filter((c) => c.enabled).length;
        return [
          `🎙️ *${cfg.botName || 'FADI KING MD'} — Female Voice Converter*`,
          `• This Chat Auto-Intercept: *${chatStatus.chatEnabled ? 'ON' : 'OFF'}*`,
          `• Global Outgoing Auto: *${vcCfg.globalAutoFromMe ? 'ON' : 'OFF'}*`,
          `• Active Female Voice: ${activeModelLabel}`,
          `• Trigger Word: \`${vcCfg.triggerKeyword}\` / \`.voicechg\``,
          `• Designated Chats: *${enabledChatCount}*`,
          `• AI Engine: ${getVoiceConversionProviderSummary()}`,
          ...(diag.fallbackTriggered && diag.status !== 'ok' && diag.status !== 'untested'
            ? [`• ⚠️ Voice Warning: ${diag.message}`]
            : []),
          ``,
          `*Commands:*`,
          `• Reply to any voice note with \`${ctx.prefix}voicechg\` [preset]`,
          `• \`${ctx.prefix}voicechg on\` [preset] — Auto-convert your outgoing voice notes in this chat`,
          `• \`${ctx.prefix}voicechg off\` — Disable auto conversion in this chat`,
          `• \`${ctx.prefix}voicechg next\` [preset] — Convert your very next outgoing voice note`,
          `• \`${ctx.prefix}voicechg global on/off\` — Auto-convert outgoing voice notes in ALL chats`,
          `• \`${ctx.prefix}voicechg preset\` — List & select female voice models`,
          `• \`${ctx.prefix}voicechg setkey <key>\` — Save ElevenLabs / Gemini API key (Owner)`,
        ].join('\n');
      };

      // Check control subcommands first
      if (sub === 'status' || sub === 'help' || sub === 'info') {
        const msg = buildStatusMessage();
        await ctx.reply(msg);
        return msg;
      }

      if (sub === 'key' || sub === 'setkey' || sub === 'apikey' || sub === 'setapi') {
        return handleRuntimeApiKeyCommand(ctx.args.slice(1));
      }

      if (sub === 'on' || sub === 'enable') {
        if (!ctx.isActivePairedUser) {
          const msg = '⛔ Restricted Owner Command: Only the user who actively paired this bot can enable automatic `.voicechg` interception.';
          await ctx.reply(msg);
          return msg;
        }
        const requestedPreset = second ? resolveFemalePreset(second) : null;
        const presetId = requestedPreset
          ? requestedPreset.customElevenLabsId || requestedPreset.preset.id
          : undefined;
        const targetJids = await expandVoiceChgChatJids();
        vipStore.setVoiceChangerChats(targetJids, {
          enabled: true,
          preset: presetId,
          enabledBy: ctx.senderNumber,
        });
        const activeVoiceId = resolveActiveElevenLabsVoiceId();
        const voiceDisplay = presetId
          ? requestedPreset?.customElevenLabsId
            ? `Custom Voice ID (\`${presetId}\`)`
            : `*${requestedPreset!.preset.label}* (\`${requestedPreset!.preset.id}\`)`
          : `Configured Voice ID (\`${activeVoiceId}\`)`;
        const msg = [
          `🎙️ *Auto Female Voice Conversion turned ON* for this chat.`,
          `• Female Voice Model: ${voiceDisplay}`,
          `• AI Engine: ${getVoiceConversionProviderSummary()}`,
          `_Send any outgoing voice note here — the bot will automatically convert it into a realistic female voice note and reply._`,
        ].join('\n');
        await ctx.reply(msg);
        return msg;
      }

      if (sub === 'off' || sub === 'disable') {
        if (!ctx.isActivePairedUser) {
          const msg = '⛔ Restricted Owner Command: Only the user who actively paired this bot can disable `.voicechg` interception.';
          await ctx.reply(msg);
          return msg;
        }
        const targetJids = await expandVoiceChgChatJids();
        vipStore.setVoiceChangerChats(targetJids, { enabled: false });
        const msg = `🔇 *Auto Female Voice Conversion turned OFF* for this chat.`;
        await ctx.reply(msg);
        return msg;
      }

      if (sub === 'next' || sub === 'once') {
        if (!ctx.isActivePairedUser) {
          const msg = '⛔ Restricted Owner Command: Only the user who actively paired this bot can arm one-shot `.voicechg next`.';
          await ctx.reply(msg);
          return msg;
        }
        const presetResolution = second ? resolveFemalePreset(second) : resolveFemalePreset(chatStatus.effectivePreset);
        const presetKey = presetResolution.customElevenLabsId || presetResolution.preset.id;
        armOneShotVoiceChg(await expandVoiceChgChatJids(), presetKey);
        const msg = `🎙️ *One-Shot Female Voice Ready!*\nSend your next voice note in this chat (within 3 minutes) — it will be converted using *${presetResolution.preset.label}* and replied as an OGG/PTT voice note.`;
        await ctx.reply(msg);
        return msg;
      }

      if (sub === 'global') {
        if (!ctx.isActivePairedUser) {
          const msg = '⛔ Restricted Owner Command: Only the user who actively paired this bot can change global `.voicechg` settings.';
          await ctx.reply(msg);
          return msg;
        }
        const toggle = second.toLowerCase();
        if (toggle !== 'on' && toggle !== 'off') {
          const msg = `Usage: \`${ctx.prefix}voicechg global on\` or \`${ctx.prefix}voicechg global off\`\nCurrent Global Mode: *${vcCfg.globalAutoFromMe ? 'ON' : 'OFF'}*`;
          await ctx.reply(msg);
          return msg;
        }
        const nextVal = toggle === 'on';
        vipStore.updateVoiceChangerConfig({ globalAutoFromMe: nextVal });
        const msg = `🎙️ Global Auto Outgoing Female Voice Conversion is now *${nextVal ? 'ON' : 'OFF'}* across all chats.`;
        await ctx.reply(msg);
        return msg;
      }

      if (sub === 'preset' || sub === 'presets' || sub === 'model' || sub === 'voice') {
        if (!second || second.toLowerCase() === 'list') {
          const listText = FEMALE_VOICE_PRESETS.map(
            (p) =>
              `• \`${p.id}\` — *${p.label}*${p.id === vcCfg.defaultPreset ? ' *(Active Default)*' : ''}\n  _${p.description}_`
          ).join('\n');
          const msg = [
            `🎙️ *Available Female Voice Presets:*`,
            listText,
            ``,
            `Set default: \`${ctx.prefix}voicechg preset <name>\` (or custom ElevenLabs Voice ID)`,
          ].join('\n');
          await ctx.reply(msg);
          return msg;
        }
        if (!ctx.isActivePairedUser) {
          const msg = '⛔ Restricted Owner Command: Only the user who actively paired this bot can change the default female voice preset.';
          await ctx.reply(msg);
          return msg;
        }
        const resolved = resolveFemalePreset(second);
        const savedId = resolved.customElevenLabsId || resolved.preset.id;
        vipStore.updateVoiceChangerConfig({ defaultPreset: savedId });
        if (chatStatus.chatEnabled) {
          vipStore.setVoiceChangerChats(await expandVoiceChgChatJids(), {
            enabled: true,
            preset: savedId,
            enabledBy: ctx.senderNumber,
          });
        }
        const msg = `🎙️ Female Voice Preset updated to *${resolved.customElevenLabsId ? `Custom (${savedId})` : resolved.preset.label}* (\`${savedId}\`).`;
        await ctx.reply(msg);
        return msg;
      }

      if (sub === 'trigger') {
        if (!ctx.isActivePairedUser) {
          const msg = '⛔ Restricted Owner Command: Only the user who actively paired this bot can update the `.voicechg` trigger keyword.';
          await ctx.reply(msg);
          return msg;
        }
        const word = second.toLowerCase().replace(/[^a-z0-9_-]/g, '');
        if (!word || word.length < 2 || word.length > 24) {
          const msg = `Usage: \`${ctx.prefix}voicechg trigger <keyword>\` (2-24 alphanumeric characters).`;
          await ctx.reply(msg);
          return msg;
        }
        vipStore.updateVoiceChangerConfig({ triggerKeyword: word });
        const msg = `🎙️ Voice conversion trigger keyword updated to \`${word}\`.`;
        await ctx.reply(msg);
        return msg;
      }

      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg = buildStatusMessage();
        await ctx.reply(msg);
        return msg;
      }

      // Convert a replied voice note / audio message directly
      const ctxInfo = extractContextInfo(ctx.msg.message);
      const stanzaId = ctxInfo?.stanzaId || '';
      const quoted = extractQuotedMessage(ctx.msg);
      const direct = unwrapMessage(ctx.msg.message);

      let targetContent =
        quoted && detectMediaType(quoted) === 'audio'
          ? quoted
          : direct && detectMediaType(direct) === 'audio'
            ? direct
            : null;
      let targetKey: WAMessageKey = ctx.msg.key;

      if ((!targetContent || !hasValidMediaPayload(targetContent)) && stanzaId && ctx.getCachedMessage) {
        const cached =
          ctx.getCachedMessage(ctx.chatId, stanzaId) ||
          (ctx.msg.key?.remoteJidAlt ? ctx.getCachedMessage(ctx.msg.key.remoteJidAlt, stanzaId) : undefined);
        const cachedInner = cached?.message ? unwrapMessage(cached.message) || cached.message : null;
        if (cachedInner && detectMediaType(cachedInner) === 'audio' && hasValidMediaPayload(cachedInner)) {
          targetContent = cachedInner;
          targetKey = cached?.key || targetKey;
        }
      }

      if (!targetContent || !hasValidMediaPayload(targetContent)) {
        const msg = buildStatusMessage();
        await ctx.reply(msg);
        return msg;
      }

      const durationSec = Number(targetContent.audioMessage?.seconds || 0);
      if (durationSec > 180) {
        const msg = 'Voice note is too long for conversion (maximum 3 minutes). Send a shorter voice note.';
        await ctx.reply(msg);
        return msg;
      }

      const explicitPresetArg = ctx.args[0]?.trim();
      const presetToUse = explicitPresetArg || chatStatus.effectivePreset;

      try {
        if (ctx.msg.key) {
          void ctx.sock.sendMessage(ctx.chatId, { react: { text: '🎙️', key: ctx.msg.key } }).catch(() => {});
        }
        const rawAudio = await downloadMessageMedia(ctx.sock, {
          key: targetKey,
          message: targetContent,
        } as WAMessage);

        const converted = await convertVoiceNoteToFemaleVoice({
          audioBuffer: rawAudio,
          inputMimeType: targetContent.audioMessage?.mimetype || 'audio/ogg; codecs=opus',
          presetName: presetToUse,
          explicitPresetRequested: Boolean(explicitPresetArg),
        });

        markVoiceChgSourceReplyHandled(ctx.msg.key?.id);
        const sent = await ctx.sock.sendMessage(
          ctx.chatId,
          {
            audio: converted.buffer,
            mimetype: converted.mimetype,
            ptt: true,
            seconds: converted.seconds,
            ...(converted.waveform ? { waveform: converted.waveform } : {}),
          },
          { quoted: ctx.msg }
        );
        if (sent?.key?.id) {
          markBotGeneratedVoiceMsgId(sent.key.id);
        }
        if (ctx.msg.key) {
          void ctx.sock.sendMessage(ctx.chatId, { react: { text: '✅', key: ctx.msg.key } }).catch(() => {});
        }
        return `Converted voice note to realistic female voice (${converted.presetLabel}) via ${converted.provider}.`;
      } catch (err) {
        if (ctx.msg.key) {
          void ctx.sock.sendMessage(ctx.chatId, { react: { text: '❌', key: ctx.msg.key } }).catch(() => {});
        }
        const msg = `🎙️ Voice conversion failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'setkey',
    aliases: ['apikey', 'setapi'],
    category: 'media',
    ownerOnly: true,
    description: 'ElevenLabs (sk_...) aur Gemini (AQ... / AIza...) API keys server DB mein save/check kare',
    usage: 'setkey <API_KEY_1> [API_KEY_2] | status | clear',
    cooldownSeconds: 2,
    execute: async (ctx) => {
      if (!ctx.isActivePairedUser) {
        const msg = '⛔ Restricted Owner Command: Only the user who actively paired this bot can configure API keys.';
        await ctx.reply(msg);
        return msg;
      }
      const tokens = ctx.args.map((t) => t.trim()).filter(Boolean);
      const firstTok = (tokens[0] || '').toLowerCase();

      if (tokens.length === 0 || firstTok === 'status' || firstTok === 'info') {
        const elPreview = isElevenLabsConfigured() ? maskApiKeyPreview(resolveElevenLabsApiKey()) : 'Not Set';
        let gemPreview = 'Not Set';
        if (isGeminiConfigured()) {
          try {
            gemPreview = maskApiKeyPreview(resolveGeminiApiKey());
          } catch {
            gemPreview = 'Configured';
          }
        }
        const msg = [
          `🔑 *AI Voice & Bot API Keys*`,
          `• ElevenLabs Key: \`${elPreview}\``,
          `• Gemini Key: \`${gemPreview}\``,
          `• Voice Engine: ${getVoiceConversionProviderSummary()}`,
          ``,
          `Save keys: \`${ctx.prefix}setkey <ELEVENLABS_OR_GEMINI_KEY> [SECOND_KEY]\``,
        ].join('\n');
        await ctx.reply(msg);
        return msg;
      }

      if (firstTok === 'clear' || firstTok === 'reset') {
        vipStore.setRuntimeApiKeys({ elevenLabsApiKey: null, geminiApiKey: null });
        const msg = `🔑 Cleared DB-saved API keys.\n• Active Engine: ${getVoiceConversionProviderSummary()}`;
        await ctx.reply(msg);
        return msg;
      }

      const patch: { elevenLabsApiKey?: string; geminiApiKey?: string } = {};
      const unknown: string[] = [];
      for (const tok of tokens) {
        if (tok.startsWith('sk_') && tok.length >= 20) {
          patch.elevenLabsApiKey = tok;
        } else if ((tok.startsWith('AQ.') || tok.startsWith('AIza')) && tok.length >= 20) {
          patch.geminiApiKey = tok;
        } else {
          unknown.push(tok.slice(0, 8));
        }
      }

      if (!patch.elevenLabsApiKey && !patch.geminiApiKey) {
        const msg = [
          `❌ Unrecognized API key format.`,
          `• ElevenLabs keys start with \`sk_...\``,
          `• Gemini keys start with \`AQ....\` or \`AIza...\``,
          `Usage: \`${ctx.prefix}setkey <key1> [key2]\``,
        ].join('\n');
        await ctx.reply(msg);
        return msg;
      }

      vipStore.setRuntimeApiKeys(patch);
      const updatedLines: string[] = [`✅ *API Key(s) Saved Securely on Server*`];
      if (patch.elevenLabsApiKey) {
        updatedLines.push(`• ElevenLabs: \`${maskApiKeyPreview(patch.elevenLabsApiKey)}\``);
      }
      if (patch.geminiApiKey) {
        updatedLines.push(`• Gemini AI: \`${maskApiKeyPreview(patch.geminiApiKey)}\``);
      }
      if (unknown.length > 0) {
        updatedLines.push(`• Ignored unrecognized token(s): ${unknown.length}`);
      }
      updatedLines.push(`• Active Engine: ${getVoiceConversionProviderSummary()}`);
      const msg = updatedLines.join('\n');
      await ctx.reply(msg);
      return msg;
    },
  },
  {
    name: 'sinfo',
    aliases: ['stickerinfo', 'stickerdata', 'stinfo'],
    category: 'media',
    description: 'Replied sticker ka pack name, author/publisher, animated/static type aur dimensions inspect kare',
    usage: 'sinfo (reply to a sticker)',
    cooldownSeconds: 2,
    execute: async (ctx) => {
      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg = 'Reply to any WhatsApp sticker with `.sinfo` to inspect its pack name, author, type, and dimensions.';
        await ctx.reply(msg);
        return msg;
      }

      const quoted = extractQuotedMessage(ctx.msg);
      const stickerMsg = quoted?.stickerMessage;
      if (!stickerMsg) {
        const msg = `Reply to a WhatsApp sticker using \`${ctx.prefix}sinfo\`.`;
        await ctx.reply(msg);
        return msg;
      }

      let inspected: ReturnType<typeof inspectWebpStickerBuffer> | null = null;
      if (hasValidMediaPayload(quoted)) {
        try {
          const buf = await downloadMessageMedia(ctx.sock, {
            key: ctx.msg.key,
            message: quoted,
          } as WAMessage);
          inspected = inspectWebpStickerBuffer(buf);
        } catch {
          // Proceed with protobuf metadata if download fails
        }
      }

      const isAnimated = Boolean(stickerMsg.isAnimated || inspected?.isAnimated);
      const isLottie = Boolean(stickerMsg.isLottie);
      const kindLabel = isLottie
        ? 'Animated (Lottie)'
        : isAnimated
          ? 'Animated (WebP)'
          : 'Static (WebP)';

      const width = inspected?.width || Number(stickerMsg.width || 0) || undefined;
      const height = inspected?.height || Number(stickerMsg.height || 0) || undefined;
      const sizeBytes = inspected?.fileSizeBytes || Number(stickerMsg.fileLength || 0) || 0;
      const sizeLabel =
        sizeBytes > 0
          ? sizeBytes >= 1024 * 1024
            ? `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`
            : `${(sizeBytes / 1024).toFixed(1)} KB`
          : 'Unknown';

      const emojisText =
        inspected?.emojis && inspected.emojis.length > 0 ? inspected.emojis.join(' ') : '';

      const lines = [
        `🏷️ *Sticker Metadata Inspector*`,
        `• Pack Name: *${inspected?.packName || 'Not embedded'}*`,
        `• Author / Publisher: *${inspected?.packPublisher || 'Not embedded'}*`,
        `• Type: *${kindLabel}*`,
        `• Dimensions: *${width && height ? `${width} × ${height} px` : 'Unknown'}*`,
        `• File Size: *${sizeLabel}*`,
        ...(inspected?.packId ? [`• Pack ID: \`${inspected.packId}\``] : []),
        ...(emojisText ? [`• Emojis: ${emojisText}`] : []),
        ...(stickerMsg.accessibilityLabel ? [`• Label: ${stickerMsg.accessibilityLabel}`] : []),
      ];

      const output = lines.join('\n');
      await ctx.reply(output);
      return output;
    },
  },
  {
    name: 'poetry',
    aliases: ['poem', 'nazm', 'ghazal'],
    category: 'media',
    description: 'Topic, mood ya language ke mutabiq Urdu/Roman Urdu ya English poetry aur shayari generate kare',
    usage: 'poetry [topic / mood / language] (e.g. .poetry friendship Roman Urdu)',
    cooldownSeconds: 3,
    execute: async (ctx) => {
      const quoted = ctx.msg ? extractQuotedMessage(ctx.msg) : null;
      const quotedText = quoted ? extractBodyText(quoted).trim() : '';
      const topic = ctx.text.trim() || quotedText || 'Heartfelt motivational & emotional Urdu shayari';

      try {
        const verse = await generatePoetryReply(topic);
        const output = `✍️ *Poetry & Shayari*\n\n${verse}`;
        await ctx.reply(output);
        return output;
      } catch (err) {
        const msg = `Poetry generation failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'bio',
    aliases: ['biogen', 'instabio', 'wabio'],
    category: 'media',
    description: 'Keywords ya personality vibe se WhatsApp, Instagram aur TikTok ke liye stylish bios generate kare',
    usage: 'bio <keywords / vibe / role> (e.g. .bio Gamer, Lahore, Minimalist)',
    cooldownSeconds: 3,
    execute: async (ctx) => {
      const quoted = ctx.msg ? extractQuotedMessage(ctx.msg) : null;
      const quotedText = quoted ? extractBodyText(quoted).trim() : '';
      const keywords = ctx.text.trim() || quotedText;

      if (!keywords) {
        const msg = `Provide keywords, vibe, or role.\nExample: \`${ctx.prefix}bio Developer, Cricket lover, Minimalist\``;
        await ctx.reply(msg);
        return msg;
      }

      try {
        const options = await generateBioOptionsReply(keywords);
        const output = `✨ *Stylish Profile Bios (${keywords.slice(0, 40)})*\n\n${options}`;
        await ctx.reply(output);
        return output;
      } catch (err) {
        const msg = `Bio generation failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'cricket',
    aliases: ['score', 'cric', 'livecricket'],
    category: 'media',
    description: 'Live cricket match scores, series updates aur current status fetch kare',
    usage: 'cricket [team or series filter]',
    cooldownSeconds: 4,
    execute: async (ctx) => {
      try {
        const summary = await fetchLiveCricketSummary(ctx.text.trim());
        await ctx.reply(summary);
        return summary;
      } catch (err) {
        const msg = `Cricket scores unavailable right now: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  {
    name: 'paymsg',
    aliases: ['paylock', 'reqpay', 'encmsg', 'admindelblock'],
    category: 'media',
    description:
      'Encrypted payment-request card bheje jo group admins delete na kar sakein; apni IB mein likhne/reply karne par automatic sab Open GCs mein bhej deta hai',
    usage: 'paymsg [amount] <link | text> (or reply to text/link in IB)',
    ownerOnly: true,
    cooldownSeconds: 3,
    execute: async (ctx) => {
      const quoted = ctx.msg ? extractQuotedMessage(ctx.msg) : null;
      const quotedText = quoted ? extractBodyText(quoted).trim() : '';

      const forceLocalHere =
        !ctx.isGroup && ctx.args[0]?.toLowerCase() === 'here' && ctx.args.length > 1;
      const effectiveCmdText = forceLocalHere
        ? ctx.text.trim().replace(/^here\s+/i, '')
        : ctx.text.trim();

      const parsed = mergePayMessageInputs(effectiveCmdText, quotedText);
      if (!parsed) {
        const msg = [
          `Provide text, a link, or reply to a text/link message with \`${ctx.prefix}paymsg\`.`,
          `• In your *IB*, typing or replying \`${ctx.prefix}paymsg\` automatically dispatches the encrypted card to *ALL Open GCs*!`,
          `• Example 1: \`${ctx.prefix}paymsg https://chat.whatsapp.com/... hello\``,
          `• Example 2: Reply to any link/text in your IB with \`${ctx.prefix}paymsg\` (or \`${ctx.prefix}paymsg extra text\`)`,
          `• Example 3: \`${ctx.prefix}paymsg $500 | https://example.com | Custom note\``,
        ].join('\n');
        await ctx.reply(msg);
        return msg;
      }

      if (!ctx.sock || ctx.isSimulated) {
        const amountLabel = `${parsed.currency} ${(parsed.amount1000 / 1000).toLocaleString('en-US')}`;
        const msg = `[Simulated Encrypted PayMsg] ${amountLabel} — ${parsed.finalText}`;
        await ctx.reply(msg);
        return msg;
      }

      try {
        const botJids = await getBotJids(ctx.sock);
        const botUserParts = new Set(botJids.map((j) => jidUserPart(j)).filter(Boolean));
        const chatTargets = [ctx.chatId, ctx.msg?.key?.remoteJidAlt].filter(Boolean) as string[];
        const isOwnBotInbox =
          !ctx.isGroup &&
          ctx.isActivePairedUser &&
          chatTargets.some((j) => botUserParts.has(jidUserPart(j)));

        const ownPn = normalizePhone(jidUserPart(ctx.sock.user?.id));
        const senderPn = isValidPhone(ctx.senderNumber) ? ctx.senderNumber : '';
        const requestFrom = senderPn
          ? `${senderPn}@s.whatsapp.net`
          : ownPn
            ? `${ownPn}@s.whatsapp.net`
            : undefined;
        const formattedAmount = `${parsed.currency} ${(parsed.amount1000 / 1000).toLocaleString('en-US')}`;

        // When Owner runs .paymsg inside their own IB (on text, link, or reply), automatically send to ALL Open GCs!
        if (isOwnBotInbox && !forceLocalHere) {
          const result = await dispatchOpenGcPayMessage(ctx.sock, {
            finalText: parsed.finalText,
            linkUrl: parsed.linkUrl,
            currency: parsed.currency,
            amount1000: parsed.amount1000,
            requestFrom,
          });
          const confirmMsg =
            result.totalOpen === 0
              ? 'No open WhatsApp groups found right now.'
              : `✅ Encrypted *${formattedAmount}* PayMsg delivered to *${result.sent}/${result.totalOpen}* Open Group(s) with Admin-Delete Lock.`;
          await ctx.reply(confirmMsg);
          return confirmMsg;
        }

        const sent = await sendEncryptedPayMessage(ctx.sock, {
          chatId: ctx.chatId,
          finalText: parsed.finalText,
          linkUrl: parsed.linkUrl,
          currency: parsed.currency,
          amount1000: parsed.amount1000,
          requestFrom,
        });

        if (ctx.isGroup && sent.keyId) {
          vipStore.registerProtectedPost(sent.keyId, ctx.chatId, sent.finalText, 0, {
            currency: sent.currency,
            amount1000: sent.amount1000,
            finalText: sent.finalText,
            linkUrl: sent.linkUrl,
            requestFrom: sent.requestFrom,
          });
        }

        return `Sent encrypted ${formattedAmount} card${ctx.isGroup ? ' with admin-delete lock' : ''}.`;
      } catch (err) {
        const msg = `Encrypted pay message failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
  ...createSocialDownloaderCommands(),
];

interface CricbuzzInningsScore {
  inningsId?: number;
  runs?: number;
  wickets?: number;
  overs?: number;
  isDeclared?: boolean;
}

interface CricbuzzMatchEntry {
  matchInfo?: {
    matchId?: number;
    seriesName?: string;
    matchDesc?: string;
    matchFormat?: string;
    state?: string;
    status?: string;
    team1?: { teamName?: string; teamSName?: string };
    team2?: { teamName?: string; teamSName?: string };
    venueInfo?: { ground?: string; city?: string };
  };
  matchScore?: {
    team1Score?: Record<string, CricbuzzInningsScore>;
    team2Score?: Record<string, CricbuzzInningsScore>;
  };
}

function formatTeamInningsScore(scoreObj?: Record<string, CricbuzzInningsScore>): string {
  if (!scoreObj) return '';
  const innings = Object.values(scoreObj)
    .filter((i) => typeof i?.runs === 'number')
    .sort((a, b) => Number(a.inningsId || 0) - Number(b.inningsId || 0));
  if (innings.length === 0) return '';
  return innings
    .map((inng) => {
      const wkts = typeof inng.wickets === 'number' ? `/${inng.wickets}` : '';
      const ov = typeof inng.overs === 'number' ? ` (${inng.overs})` : '';
      const dec = inng.isDeclared ? 'd' : '';
      return `${inng.runs}${wkts}${dec}${ov}`;
    })
    .join(' & ');
}

function extractCricbuzzMatchesFromHtml(html: string): CricbuzzMatchEntry[] {
  const unescaped = html.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  const seenIds = new Set<number>();
  const matches: CricbuzzMatchEntry[] = [];
  const marker = '{"matchInfo":{';
  let cursor = 0;

  while (cursor < unescaped.length) {
    const start = unescaped.indexOf(marker, cursor);
    if (start === -1) break;

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;

    for (let i = start; i < unescaped.length && i < start + 8000; i += 1) {
      const ch = unescaped[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (!inString) {
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
    }

    if (end > start) {
      try {
        const obj = JSON.parse(unescaped.slice(start, end)) as CricbuzzMatchEntry;
        const id = Number(obj.matchInfo?.matchId || 0);
        if (id && !seenIds.has(id) && obj.matchInfo?.team1 && obj.matchInfo?.team2) {
          seenIds.add(id);
          matches.push(obj);
        }
      } catch {
        // Ignore partial chunk split objects
      }
      cursor = end;
    } else {
      cursor = start + marker.length;
    }
  }

  return matches;
}

function decodeBasicXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

export async function fetchLiveCricketSummary(queryFilter?: string): Promise<string> {
  const filter = (queryFilter || '').trim().toLowerCase();

  // 1. Primary rich source: Cricbuzz live scores
  try {
    const res = await fetch('https://www.cricbuzz.com/cricket-match/live-scores', {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'text/html',
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (res.ok) {
      const html = await res.text();
      const parsed = extractCricbuzzMatchesFromHtml(html);

      if (parsed.length > 0) {
        const priority = (stateRaw?: string): number => {
          const s = (stateRaw || '').toLowerCase();
          if (s.includes('progress') || s.includes('live')) return 0;
          if (s.includes('delay') || s.includes('break') || s.includes('stumps') || s.includes('rain')) return 1;
          if (s.includes('complete')) return 2;
          return 3;
        };

        const sorted = [...parsed].sort(
          (a, b) => priority(a.matchInfo?.state) - priority(b.matchInfo?.state)
        );

        const filtered = filter
          ? sorted.filter((m) => {
              const hay = [
                m.matchInfo?.seriesName,
                m.matchInfo?.matchDesc,
                m.matchInfo?.team1?.teamName,
                m.matchInfo?.team1?.teamSName,
                m.matchInfo?.team2?.teamName,
                m.matchInfo?.team2?.teamSName,
                m.matchInfo?.status,
              ]
                .filter(Boolean)
                .join(' ')
                .toLowerCase();
              return hay.includes(filter);
            })
          : sorted;

        const list = (filtered.length > 0 ? filtered : sorted).slice(0, 7);
        const filterNote =
          filter && filtered.length === 0
            ? `_No exact match for "${queryFilter}" — showing top live matches:_\n\n`
            : '';

        const blocks = list.map((m, idx) => {
          const info = m.matchInfo!;
          const t1 = info.team1?.teamSName || info.team1?.teamName || 'Team 1';
          const t2 = info.team2?.teamSName || info.team2?.teamName || 'Team 2';
          const s1 = formatTeamInningsScore(m.matchScore?.team1Score);
          const s2 = formatTeamInningsScore(m.matchScore?.team2Score);
          const stateRaw = (info.state || '').toLowerCase();
          const badge =
            stateRaw.includes('progress') || stateRaw.includes('live')
              ? '🔴 LIVE'
              : stateRaw.includes('delay') || stateRaw.includes('break') || stateRaw.includes('stumps')
                ? '🟡 ' + (info.state || 'Update')
                : stateRaw.includes('complete')
                  ? '✅ Result'
                  : '🕒 ' + (info.state || 'Scheduled');

          const scoreLines =
            s1 || s2
              ? [`   ${t1}: *${s1 || 'Yet to bat'}*`, `   ${t2}: *${s2 || 'Yet to bat'}*`]
              : [];

          return [
            `${idx + 1}. *${info.team1?.teamName || t1} vs ${info.team2?.teamName || t2}* (${info.matchDesc || info.matchFormat || 'Match'})`,
            ...(info.seriesName ? [`   _${info.seriesName}_`] : []),
            ...scoreLines,
            `   ${badge}: ${info.status || info.state || 'Live updates'}`,
          ].join('\n');
        });

        return [
          `🏏 *LIVE CRICKET SCORES*`,
          '',
          `${filterNote}${blocks.join('\n\n')}`,
        ].join('\n');
      }
    }
  } catch {
    // Fall back to ESPNcricinfo RSS feed below
  }

  // 2. Fallback source: ESPNcricinfo live scores XML RSS
  const rssRes = await fetch('https://static.cricinfo.com/rss/livescores.xml', {
    signal: AbortSignal.timeout(10_000),
  });
  if (!rssRes.ok) {
    throw new Error(`Cricket feed returned HTTP ${rssRes.status}`);
  }
  const xml = await rssRes.text();
  const titles = Array.from(xml.matchAll(/<item>[\s\S]*?<title>([\s\S]*?)<\/title>/g))
    .map((m) => decodeBasicXmlEntities(m[1]))
    .filter(Boolean);

  if (titles.length === 0) {
    return '🏏 *Live Cricket Scores*\nNo active or recent matches found right now.';
  }

  const matched = filter ? titles.filter((t) => t.toLowerCase().includes(filter)) : titles;
  const shown = (matched.length > 0 ? matched : titles).slice(0, 10);
  const note =
    filter && matched.length === 0
      ? `_No exact match for "${queryFilter}" — showing current scoreboard:_\n\n`
      : '';

  return [
    `🏏 *LIVE CRICKET SCORES*`,
    '',
    `${note}${shown.map((t, i) => `${i + 1}. *${t}*`).join('\n')}`,
  ].join('\n');
}

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  if (h === '::1' || h.startsWith('[::1]')) return true;
  return false;
}

async function inspectUrlSafety(initialUrl: string): Promise<string> {
  let currentUrl: URL;
  try {
    currentUrl = new URL(initialUrl);
  } catch {
    return `⚠️ *Invalid URL:* Could not parse \`${initialUrl}\`.`;
  }

  const findings: string[] = [];
  let riskScore = 0;

  if (currentUrl.protocol !== 'https:') {
    riskScore += 2;
    findings.push(`Uses unencrypted *${currentUrl.protocol.replace(':', '').toUpperCase()}* instead of HTTPS.`);
  }

  const host = currentUrl.hostname.toLowerCase();
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) {
    riskScore += 3;
    findings.push('Host is a raw IP address rather than a registered domain.');
  }
  if (host.includes('xn--')) {
    riskScore += 3;
    findings.push('Contains Punycode (`xn--`) which can be used for look-alike domain spoofing.');
  }

  const shorteners = new Set([
    'bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'is.gd', 'cutt.ly', 'rb.gy', 'ow.ly', 'shorturl.at',
  ]);
  if (shorteners.has(host)) {
    riskScore += 1;
    findings.push(`URL shortener detected (*${host}*). Tracing redirect target...`);
  }

  const riskyTlds = ['.tk', '.ml', '.ga', '.cf', '.gq', '.top', '.xyz', '.zip', '.mov', '.click', '.work'];
  if (riskyTlds.some((tld) => host.endsWith(tld))) {
    riskScore += 2;
    findings.push(`Uses high-risk or commonly abused TLD (*${host.slice(host.lastIndexOf('.'))}*).`);
  }

  if (
    /whatsapp|paypal|binance|facebook|instagram|google|apple|amazon|bank|verify|login|free-?nitro|claim|airdrop/i.test(
      host + currentUrl.pathname
    ) &&
    !/(^|\.)(whatsapp\.com|whatsapp\.net|facebook\.com|instagram\.com|google\.com|youtube\.com|apple\.com|amazon\.com|paypal\.com|binance\.com|github\.com)$/i.test(
      host
    )
  ) {
    riskScore += 3;
    findings.push('Domain or path mimics a sensitive brand/login or giveaway lure.');
  }

  if (currentUrl.username || currentUrl.password || currentUrl.href.includes('@')) {
    riskScore += 3;
    findings.push('Contains `@` or embedded credentials in URL (classic spoofing technique).');
  }

  const chain: string[] = [currentUrl.toString()];
  let finalUrl = currentUrl.toString();
  let httpStatus = 'Not queried';

  if (isPrivateOrLoopbackHost(host)) {
    riskScore += 4;
    findings.push('Points to a private/loopback internal network address (blocked from probing).');
  } else {
    let cursor = currentUrl.toString();
    for (let hop = 0; hop < 5; hop += 1) {
      try {
        const parsedHop = new URL(cursor);
        if (isPrivateOrLoopbackHost(parsedHop.hostname)) {
          riskScore += 4;
          findings.push(`Redirected into private/local host (*${parsedHop.hostname}*).`);
          break;
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3500);
        const res = await fetch(cursor, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LinkSafetyCheck/1.0)' },
        });
        clearTimeout(timer);
        httpStatus = `HTTP ${res.status}`;
        void res.body?.cancel().catch(() => {});

        const location = res.headers.get('location');
        if (location && res.status >= 300 && res.status < 400) {
          const nextUrl = new URL(location, cursor).toString();
          chain.push(nextUrl);
          cursor = nextUrl;
          finalUrl = nextUrl;
        } else {
          break;
        }
      } catch (err) {
        httpStatus = `Unreachable (${(err as Error).name === 'AbortError' ? 'Timeout' : 'Network error'})`;
        break;
      }
    }
  }

  if (chain.length > 2) {
    riskScore += 1;
    findings.push(`Followed *${chain.length - 1}* HTTP redirect(s) to final destination.`);
  }

  const finalHost = (() => {
    try {
      return new URL(finalUrl).hostname.toLowerCase();
    } catch {
      return host;
    }
  })();

  if (finalHost !== host && riskyTlds.some((tld) => finalHost.endsWith(tld))) {
    riskScore += 2;
    findings.push(`Final destination domain (*${finalHost}*) uses a suspicious TLD.`);
  }

  const verdict =
    riskScore >= 4
      ? '🔴 *HIGH RISK / SUSPICIOUS*'
      : riskScore >= 2
        ? '🟡 *CAUTION ADVISED*'
        : '🟢 *LOOKS SAFE (Low Risk)*';

  return [
    `🔎 *Link Safety Inspection*`,
    `• Verdict: ${verdict}`,
    `• Submitted Host: \`${host}\``,
    `• Final Destination: ${finalUrl}`,
    `• Probe Status: ${httpStatus} (${chain.length - 1} redirect${chain.length - 1 === 1 ? '' : 's'})`,
    ...(findings.length > 0
      ? ['', '*Signals Found:*', ...findings.map((f) => `• ${f}`)]
      : ['', '• No common phishing, IP-literal, punycode, or HTTP downgrade red flags detected.']),
  ].join('\n');
}

async function runSocialDownloaderCommand(
  ctx: CommandContext,
  platform: SocialPlatform,
  label: string,
  audioOnly = false
): Promise<string> {
  const quotedMsgText = ctx.msg ? extractBodyText(extractQuotedMessage(ctx.msg) || undefined) : '';
  const url = extractFirstValidUrl(ctx.text || quotedMsgText);
  if (!url) {
    const msg = `Provide a ${label} link.\nUsage: \`${ctx.prefix}${ctx.commandName} <url>\``;
    await ctx.reply(msg);
    return msg;
  }

  if (!ctx.sock || ctx.isSimulated) {
    const msg = `[Simulated] Ready to download ${label} media without watermark from:\n${url}`;
    await ctx.reply(msg);
    return msg;
  }

  await ctx.reply(`⏳ Downloading ${label} media (${audioOnly ? 'Audio' : 'No-Watermark HD'})...`);

  try {
    const result = await downloadSocialMedia({ platform, url, audioOnly });
    const cfg = loadConfig();
    const captionHeader = [
      `✅ *${label} Downloader*`,
      result.title ? `• Title: ${result.title}` : '',
      result.author ? `• Creator: ${result.author}` : '',
      `• Downloaded by *${cfg.botName || 'FADI KING MD'}*`,
    ]
      .filter(Boolean)
      .join('\n');

    for (let i = 0; i < result.items.length; i += 1) {
      const item = result.items[i];
      const itemCaption = i === 0 ? captionHeader : undefined;
      if (item.kind === 'video') {
        await ctx.sock.sendMessage(
          ctx.chatId,
          {
            video: item.buffer,
            mimetype: item.mimetype || 'video/mp4',
            caption: itemCaption,
          },
          { quoted: ctx.msg ?? undefined }
        );
      } else if (item.kind === 'image') {
        await ctx.sock.sendMessage(
          ctx.chatId,
          {
            image: item.buffer,
            caption: itemCaption,
          },
          { quoted: ctx.msg ?? undefined }
        );
      } else {
        await ctx.sock.sendMessage(
          ctx.chatId,
          {
            audio: item.buffer,
            mimetype: item.mimetype || 'audio/mpeg',
            ptt: false,
            fileName: item.filename || `${platform}-audio.mp3`,
          },
          { quoted: ctx.msg ?? undefined }
        );
      }
    }

    return `Delivered ${result.items.length} ${label} media file(s).`;
  } catch (err) {
    const msg = `${label} download failed: ${(err as Error).message}`;
    await ctx.reply(msg);
    return msg;
  }
}

async function runPlayAudioCommand(ctx: CommandContext): Promise<string> {
  const quotedMsgText = ctx.msg ? extractBodyText(extractQuotedMessage(ctx.msg) || undefined) : '';
  const query = (ctx.text || quotedMsgText || '').trim();
  if (!query) {
    const msg =
      `Provide a song name, naat, or YouTube link to play.\n` +
      `Usage: \`${ctx.prefix}${ctx.commandName} phir bula muj ko madina\``;
    await ctx.reply(msg);
    return msg;
  }

  const cfg = loadConfig();
  const botName = (cfg.botName || 'FADI KING MD').trim();
  const portalUrl = (cfg.botPortalUrl || 'https://fadi-king-md-production.up.railway.app').trim();

  if (!ctx.sock || ctx.isSimulated) {
    try {
      const track = await searchYouTubeTrack(query);
      const preview = [
        `🔎 *Found Track for "${query}":*`,
        `🎵 *${track.title}*`,
        `⏱️ Duration: ${track.durationMinutesText} (${track.durationText})`,
        `👤 Channel: ${track.author}`,
        `🔗 ${track.url}`,
      ].join('\n');
      await ctx.reply(preview);
      return preview;
    } catch (err) {
      const msg = `Search failed: ${(err as Error).message}`;
      await ctx.reply(msg);
      return msg;
    }
  }

  if (ctx.msg?.key) {
    await ctx.sock.sendMessage(ctx.chatId, { react: { text: '🔎', key: ctx.msg.key } }).catch(() => {});
  }
  await ctx.reply(`🔎 *Searching for "${query}"...*`);

  try {
    const result = await downloadYouTubePlayAudio(query);
    const { track } = result;
    const durationDisplay =
      track.durationMinutesText && track.durationMinutesText !== 'Unknown'
        ? `${track.durationMinutesText} (${track.durationText})`
        : track.durationText || 'Audio';

    const cardCaption = [
      `╔═══════ ✦ ═══════╗`,
      `  ❄️🌹 *${botName}* 🌹❄️`,
      `╚═══════ ✦ ═══════╝`,
      ``,
      `🎵 *${track.title}*`,
      ``,
      `⏱️ *Duration:* ${durationDisplay}`,
      track.author ? `👤 *Channel:* ${track.author}` : '',
      ``,
      `┃ 🌐 ${portalUrl}`,
      `┃ *POWERED BY ${botName.toUpperCase()}* 🤖`,
    ]
      .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
      .join('\n');

    if (result.thumbnailBuffer) {
      await ctx.sock.sendMessage(
        ctx.chatId,
        {
          image: result.thumbnailBuffer,
          caption: cardCaption,
        },
        { quoted: ctx.msg ?? undefined }
      );
    } else {
      await ctx.reply(cardCaption);
    }

    await ctx.sock.sendMessage(
      ctx.chatId,
      {
        audio: result.audioBuffer,
        mimetype: result.mimetype || 'audio/mpeg',
        ptt: false,
        fileName: result.filename,
      },
      { quoted: ctx.msg ?? undefined }
    );

    if (ctx.msg?.key) {
      await ctx.sock.sendMessage(ctx.chatId, { react: { text: '🎵', key: ctx.msg.key } }).catch(() => {});
    }

    return `Sent MP3 audio for "${track.title}" (${(result.audioBuffer.length / (1024 * 1024)).toFixed(1)} MB).`;
  } catch (err) {
    if (ctx.msg?.key) {
      await ctx.sock.sendMessage(ctx.chatId, { react: { text: '❌', key: ctx.msg.key } }).catch(() => {});
    }
    const msg = `❌ Audio search/download failed: ${(err as Error).message}`;
    await ctx.reply(msg);
    return msg;
  }
}

function createSocialDownloaderCommands(): BotCommand[] {
  return [
    {
      name: 'play',
      aliases: ['song', 'music', 'mp3', 'ytplay'],
      category: 'media',
      description: 'Kisi bhi song, naat, ya video ka naam search karke thumbnail aur MP3 audio download kare',
      usage: 'play <song / search query or YouTube link>',
      cooldownSeconds: 5,
      execute: async (ctx) => runPlayAudioCommand(ctx),
    },
    {
      name: 'tiktok',
      aliases: ['tt', 'tiktokdl', 'ttdl'],
      category: 'media',
      description: 'TikTok video ya slideshow bina watermark HD quality mein download kare',
      usage: 'tiktok <url>',
      cooldownSeconds: 5,
      execute: async (ctx) => {
        const audioOnly = ctx.args.some((a) => a.toLowerCase() === '--audio' || a.toLowerCase() === 'audio');
        return runSocialDownloaderCommand(ctx, 'tiktok', 'TikTok', audioOnly);
      },
    },
    {
      name: 'ig',
      aliases: ['instagram', 'reel', 'igdl'],
      category: 'media',
      description: 'Instagram Reels, Videos aur Posts bina watermark download kare',
      usage: 'ig <url>',
      cooldownSeconds: 5,
      execute: async (ctx) => runSocialDownloaderCommand(ctx, 'instagram', 'Instagram', false),
    },
    {
      name: 'yt',
      aliases: ['youtube', 'ytmp4', 'ytmp3', 'yta', 'ytv'],
      category: 'media',
      description: 'YouTube video (.yt/.ytmp4) ya MP3 audio (.ytmp3/.yta) download kare',
      usage: 'yt <url> | ytmp3 <url>',
      cooldownSeconds: 5,
      execute: async (ctx) => {
        const cmd = ctx.commandName.toLowerCase();
        const audioOnly =
          cmd === 'ytmp3' ||
          cmd === 'yta' ||
          ctx.args.some((a) => a.toLowerCase() === '--audio' || a.toLowerCase() === 'mp3');
        return runSocialDownloaderCommand(ctx, 'youtube', 'YouTube', audioOnly);
      },
    },
    {
      name: 'fb',
      aliases: ['facebook', 'fbdl', 'fbvideo'],
      category: 'media',
      description: 'Facebook Reels aur HD videos direct download kare',
      usage: 'fb <url>',
      cooldownSeconds: 5,
      execute: async (ctx) => runSocialDownloaderCommand(ctx, 'facebook', 'Facebook', false),
    },
    {
      name: 'twitter',
      aliases: ['x', 'tw', 'xdl'],
      category: 'media',
      description: 'Twitter / X videos aur photos high quality mein download kare',
      usage: 'twitter <url>',
      cooldownSeconds: 5,
      execute: async (ctx) => runSocialDownloaderCommand(ctx, 'twitter', 'Twitter / X', false),
    },
    {
      name: 'pinterest',
      aliases: ['pinmedia', 'pindl', 'pint'],
      category: 'media',
      description: 'Pinterest videos aur high-res images download kare',
      usage: 'pinterest <url>',
      cooldownSeconds: 5,
      execute: async (ctx) => runSocialDownloaderCommand(ctx, 'pinterest', 'Pinterest', false),
    },
  ];
}

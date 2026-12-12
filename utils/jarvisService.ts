import { GoogleGenAI } from '@google/genai';
import { isGeminiConfigured, resolveGeminiApiKey, synthesizePakistaniFemaleTts } from './geminiService.ts';
import {
  extractContextInfo,
  getBotJids,
  isLidUser,
  jidUserPart,
  normalizeBareJid,
} from './jidHelper.ts';
import { logger } from './logger.ts';
import { convertAudioPartsToWhatsAppVoice, isFfmpegAvailable } from './mediaHelper.ts';
import { getInitialEnvRuntimeKeys, vipStore } from './vipStore.ts';
import {
  buildSpeakerLockedVoiceSettings,
  classifyElevenLabsHttpError,
  DEFAULT_ELEVENLABS_VOICE_ID,
  fetchElevenLabsNativeVoiceSettings,
  getLastVoiceDiagnostic,
  isValidElevenLabsVoiceId,
  maskApiKeyPreview,
  recordVoiceDiagnostic,
  resolveActiveElevenLabsVoiceId,
  resolveElevenLabsApiKey,
  type VoiceDiagnosticState,
} from './voiceChanger.ts';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';

export const DEFAULT_JARVIS_FEMALE_VOICE_ID = DEFAULT_ELEVENLABS_VOICE_ID; // Active ElevenLabs Voice ID
export const PREMADE_FEMALE_FALLBACK_VOICE_ID = 'EXAVITQu4vr4xnSDxMaL'; // Premade female fallback if account plan blocks library voices

export const FADI_KING_PROMO_TEXT = [
  'یہ سروس فادی کنگ کی طرف سے پیش کی گئی تھی۔ اگر آپ کو مزید ایسی پرو ایپس یا ٹولز چاہیے تو فادی کنگ کا آفیشل سٹور وزٹ کریں: https://fadi-king-store11.vercel.app/',
  'اور آپ فادی کنگ کا آفیشل ایم ڈی بوٹ بھی استعمال کر سکتے ہیں جو بالکل محفوظ ہے: https://fadi-king-md-production.up.railway.app',
  'نوٹ: اگر آپ کو اپنی کسی بھی قسم کی ویب سائٹ بنوانی ہو تو ڈویلپر فادی کنگ سے براہِ راست واٹس ایپ پر رابطہ کریں: +92 306 5001442',
].join('\n');

export const FADI_KING_PROMO_VOICE =
  'یہ سروس فادی کنگ کی طرف سے پیش کی گئی تھی۔ اگر آپ کو مزید ایسی پرو ایپس یا ٹولز چاہئیں تو فادی کنگ کا آفیشل سٹور وزٹ کریں، اور آپ فادی کنگ کا آفیشل ایم ڈی بوٹ بھی استعمال کر سکتے ہیں جو بالکل محفوظ ہے۔ نوٹ: اگر آپ کو اپنی کسی بھی قسم کی ویب سائٹ بنوانی ہو تو ڈویلپر فادی کنگ سے براہِ راست واٹس ایپ پر رابطہ کریں: +92 306 5001442۔';

export function sanitizePersonaText(rawText: string): string {
  let out = String(rawText || '').trim();
  if (!out) return '';
  // Strictly strip any leaked AI persona/model names
  out = out
    .replace(/\bjarvis(?:\s+(?:female\s+)?ai)?\b/gi, 'فادی کنگ ڈیجیٹل اسسٹنٹ')
    .replace(/جاروس(?:\s*اے\s*آئی)?/g, 'فادی کنگ ڈیجیٹل اسسٹنٹ')
    .replace(/\b(?:gemini|chatgpt|gpt-?\d*|openai|claude|anthropic|google\s+ai)\b/gi, 'فادی کنگ ڈیجیٹل اسسٹنٹ');
  // Remove any accidental partial promo block so appendFadiKingPromo appends one clean canonical block
  out = out
    .replace(/یہ سروس فادی کنگ کی طرف سے پیش کی گئی تھی[\s\S]*$/m, '')
    .trim();
  return out;
}

export function isFadiKingServiceInquiry(userText: string): boolean {
  const clean = String(userText || '').trim();
  if (!clean) return false;
  return /(?:fadi\s*king.*(?:store|bot|web|site|app|tool|contact|number|service|link)|(?:website|web\s*site|web\s*dev|pro\s*apps?|tools?\s*(?:chahiye|chaiye|store|link|btao|batao|den|do)|md\s*bot|official\s*bot|store\s*link|developer\s*contact|fadi.*number)|ویب\s*سائٹ|پرو\s*ایپس|ایپس\s*یا\s*ٹولز|فادی\s*کنگ.*(?:نمبر|رابطہ|سٹور|بوٹ|ویب))/i.test(
    clean
  );
}

export function appendFadiKingPromo(rawText: string): string {
  const cleanCore = sanitizePersonaText(rawText);
  if (!cleanCore) {
    return FADI_KING_PROMO_TEXT;
  }
  return `${cleanCore}\n\n${FADI_KING_PROMO_TEXT}`;
}

export function appendFadiKingPromoIfRelevant(rawText: string, userQuery?: string): string {
  const cleanCore = sanitizePersonaText(rawText);
  if (!isFadiKingServiceInquiry(userQuery || '')) {
    return cleanCore;
  }
  if (!cleanCore) {
    return FADI_KING_PROMO_TEXT;
  }
  return `${cleanCore}\n\n${FADI_KING_PROMO_TEXT}`;
}

export function buildVoiceSpeechWithPromo(rawText: string, includePromo = false): string {
  const cleanCore = sanitizePersonaText(rawText)
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[*_`~#>]/g, '')
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!includePromo) {
    return cleanCore.slice(0, 480);
  }
  const maxCoreLen = Math.max(160, 620 - FADI_KING_PROMO_VOICE.length - 4);
  const trimmedCore = cleanCore.slice(0, maxCoreLen).trim();
  return trimmedCore ? `${trimmedCore} ${FADI_KING_PROMO_VOICE}` : FADI_KING_PROMO_VOICE;
}

export function resolveJarvisVoiceId(): string {
  return resolveActiveElevenLabsVoiceId();
}

export function getJarvisStatusSummary(): {
  geminiReady: boolean;
  geminiPreview: string;
  geminiSource: 'database' | 'env' | 'none';
  elevenLabsReady: boolean;
  voiceId: string;
  voiceIdSource: 'database' | 'env' | 'default';
  elevenLabsPreview: string;
  elevenLabsSource: 'database' | 'env' | 'none';
  voiceDiagnostic: VoiceDiagnosticState;
} {
  const dbKeys = vipStore.getRuntimeApiKeys();
  const initialEnv = getInitialEnvRuntimeKeys();
  const elKey = resolveElevenLabsApiKey();
  let gemKey = '';
  if (isGeminiConfigured()) {
    try {
      gemKey = resolveGeminiApiKey();
    } catch {
      gemKey = '';
    }
  }

  const hasEnvGem = Boolean(
    (initialEnv.geminiApiKey || process.env.GEMINI_API_KEY || '').trim() &&
      (initialEnv.geminiApiKey || process.env.GEMINI_API_KEY || '').trim() !== 'MY_GEMINI_API_KEY'
  );
  const hasEnvEl = Boolean(
    (initialEnv.elevenLabsApiKey || process.env.ELEVENLABS_API_KEY || '').trim().length >= 10
  );
  const hasEnvVoice =
    isValidElevenLabsVoiceId(initialEnv.elevenLabsVoiceId) ||
    isValidElevenLabsVoiceId(initialEnv.elevenLabsFemaleVoiceId);

  return {
    geminiReady: Boolean(gemKey),
    geminiPreview: gemKey ? maskApiKeyPreview(gemKey) : 'Not Set',
    geminiSource: dbKeys.geminiApiKey ? 'database' : hasEnvGem ? 'env' : 'none',
    elevenLabsReady: Boolean(elKey),
    voiceId: resolveJarvisVoiceId(),
    voiceIdSource: isValidElevenLabsVoiceId(dbKeys.elevenLabsVoiceId)
      ? 'database'
      : hasEnvVoice
        ? 'env'
        : 'default',
    elevenLabsPreview: elKey ? maskApiKeyPreview(elKey) : 'Not Set',
    elevenLabsSource: dbKeys.elevenLabsApiKey ? 'database' : hasEnvEl ? 'env' : 'none',
    voiceDiagnostic: getLastVoiceDiagnostic(),
  };
}

export async function isBotExplicitlyMentioned(
  sock: WASocket,
  msg: WAMessage,
  body: string
): Promise<{ mentioned: boolean; botJids: string[] }> {
  const botJids = await getBotJids(sock);
  if (botJids.length === 0) {
    return { mentioned: false, botJids: [] };
  }

  const botBareSet = new Set(botJids.map((j) => normalizeBareJid(j).toLowerCase()).filter(Boolean));
  const botUserSet = new Set(botJids.map((j) => jidUserPart(j).toLowerCase()).filter(Boolean));

  const ctxInfo = extractContextInfo(msg.message);
  const mentionedList = Array.isArray(ctxInfo?.mentionedJid) ? ctxInfo.mentionedJid : [];

  for (const rawMention of mentionedList) {
    const bare = normalizeBareJid(rawMention).toLowerCase();
    if (!bare) continue;
    if (botBareSet.has(bare)) {
      return { mentioned: true, botJids };
    }
    const userPart = jidUserPart(bare).toLowerCase();
    if (userPart && botUserSet.has(userPart)) {
      return { mentioned: true, botJids };
    }
    if (isLidUser(bare) && sock.signalRepository?.lidMapping?.getPNForLID) {
      try {
        const pn = await sock.signalRepository.lidMapping.getPNForLID(bare);
        const normPn = normalizeBareJid(pn).toLowerCase();
        const pnUser = jidUserPart(normPn).toLowerCase();
        if ((normPn && botBareSet.has(normPn)) || (pnUser && botUserSet.has(pnUser))) {
          return { mentioned: true, botJids };
        }
      } catch {
        // Ignore missing LID mapping
      }
    }
  }

  // Fallback for WhatsApp clients/forwards that preserve @<botNumber> in text without mentionedJid
  if (body) {
    for (const userPart of botUserSet) {
      if (!userPart || userPart.length < 6) continue;
      const escaped = userPart.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`(?:^|\\s)@${escaped}(?=\\s|$|[,.:;!?])`, 'i');
      if (regex.test(body)) {
        return { mentioned: true, botJids };
      }
    }
  }

  return { mentioned: false, botJids };
}

export function stripBotMentionFromText(body: string, botJids: string[]): string {
  let cleaned = String(body || '').trim();
  if (!cleaned) return '';

  const userParts = Array.from(
    new Set(botJids.map((j) => jidUserPart(j)).filter((u) => Boolean(u && u.length >= 5)))
  );
  for (const user of userParts) {
    const escaped = user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    cleaned = cleaned.replace(new RegExp(`@${escaped}\\b`, 'gi'), ' ');
  }
  return cleaned.replace(/\s+/g, ' ').trim();
}

export interface JarvisReplyOptions {
  senderName?: string;
  quotedText?: string;
  recentContext?: string;
  imageBuffer?: Buffer;
  imageMimeType?: string;
  audioBuffer?: Buffer;
  audioMimeType?: string;
  isGroup?: boolean;
}

function normalizeGeminiAudioMimeType(rawMime?: string): string {
  const base = String(rawMime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!base || base === 'application/octet-stream') return 'audio/ogg';
  if (base === 'audio/m4a' || base === 'audio/x-m4a') return 'audio/mp4';
  if (base === 'audio/opus') return 'audio/ogg';
  if (base.startsWith('audio/')) return base;
  return 'audio/ogg';
}

export async function generateJarvisReply(
  userMessage: string,
  opts: JarvisReplyOptions = {}
): Promise<string> {
  const apiKey = resolveGeminiApiKey();
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const senderName = (opts.senderName || 'Friend').trim() || 'Friend';
  const prompt = userMessage.trim().slice(0, 2200);
  const hasAudio = Boolean(opts.audioBuffer && opts.audioBuffer.length > 0);
  const hasImage = Boolean(opts.imageBuffer && opts.imageBuffer.length > 0);

  const contextSections: string[] = [];
  if (opts.recentContext?.trim()) {
    contextSections.push(`Recent chat context:\n${opts.recentContext.trim().slice(0, 1200)}`);
  }
  if (opts.quotedText?.trim()) {
    contextSections.push(`Quoted message:\n"${opts.quotedText.trim().slice(0, 700)}"`);
  }
  if (hasAudio) {
    contextSections.push(
      prompt
        ? `${senderName} sent an audio/voice note with this note: "${prompt}". Listen carefully to the attached voice note, understand what they said, and answer naturally in the exact same language they spoke.`
        : `${senderName} sent a voice note. Listen directly to what they said in the attached audio, understand their question or message, and reply naturally and briefly in the exact same language they spoke.`
    );
  } else {
    contextSections.push(
      prompt
        ? `${senderName} said: ${prompt}`
        : hasImage
          ? `${senderName} shared an image. Explain or respond helpfully in Pakistani Urdu.`
          : `${senderName} sent a message. Greet them warmly in Pakistani Urdu and ask how you can help.`
    );
  }

  const parts: Array<
    { text: string } | { inlineData: { mimeType: string; data: string } }
  > = [];
  if (hasAudio && opts.audioBuffer) {
    parts.push({
      inlineData: {
        mimeType: normalizeGeminiAudioMimeType(opts.audioMimeType),
        data: opts.audioBuffer.toString('base64'),
      },
    });
  }
  if (hasImage && opts.imageBuffer) {
    parts.push({
      inlineData: {
        mimeType: opts.imageMimeType || 'image/jpeg',
        data: opts.imageBuffer.toString('base64'),
      },
    });
  }
  parts.push({ text: contextSections.join('\n\n') });

  const languageRule = hasAudio
    ? 'SAME-LANGUAGE VOICE REPLY RULE: Understand the spoken voice note directly from the audio. Reply naturally, politely, and warmly in the EXACT SAME language and script style the user spoke in the voice note (if Urdu/Hindi use simple conversational Urdu script; if English use natural casual English; if another language use that language).'
    : 'FRIENDLY CASUAL PAKISTANI URDU: Speak in a warm, relaxed, friendly everyday Pakistani Urdu tone—just like a real person chatting comfortably on WhatsApp. Use simple everyday Urdu script by default, or natural casual Roman Urdu if the user writes in Roman Urdu. Avoid stiff, formal, or bookish Urdu.';

  const systemInstruction = [
    'You are the friendly official WhatsApp assistant created by Fadi King (فادی کنگ).',
    'STRICT IDENTITY RULE: Never mention or use the name "Jarvis", "Gemini", "ChatGPT", "Claude", or any AI model/persona name. If asked who made you, casually say that Fadi King made you.',
    languageRule,
    'CONCISE & ULTRA-SHORT: Keep every reply ultra-short, direct, and to the point (1-2 brief sentences, ideally under 25 words for normal chat). Never write long paragraphs, robotic intros, or unnecessary details unless the user explicitly asks for a detailed explanation.',
    'NO REPETITIVE PROMO: Do NOT attach ads, store links, bot links, or developer phone numbers to normal everyday replies. Only mention Fadi King’s store (https://fadi-king-store11.vercel.app/), bot (https://fadi-king-md-production.up.railway.app), or WhatsApp (+92 306 5001442) if the user specifically asks for tools, apps, a bot, website help, or Fadi King’s contact.',
    'VOICE-FRIENDLY STYLE: Avoid markdown (*, _, `), bullet lists, and heavy emojis so your answer works naturally as both a short chat reply and a short WhatsApp voice note.',
  ].join(' ');

  const callModel = async (model: string) =>
    ai.models.generateContent({
      model,
      contents: [{ role: 'user', parts }],
      config: { systemInstruction },
    });

  let response;
  try {
    response = await callModel('gemini-4-hydrogen');
  } catch (primaryErr) {
    const primaryMsg = String((primaryErr as Error)?.message || primaryErr || '');
    logger.warn('assistant', `Primary Gemini call failed (${primaryMsg}); trying lite fallback`);
    try {
      response = await callModel('gemini-3.5-flash-lite');
    } catch (fallbackErr) {
      const msg = String((fallbackErr as Error)?.message || fallbackErr || '');
      if (/503|429|UNAVAILABLE|high demand|overloaded|timed out/i.test(msg)) {
        await new Promise((r) => setTimeout(r, 1500));
        response = await callModel('gemini-3.5-flash-lite');
      } else {
        throw fallbackErr;
      }
    }
  }

  const rawReply = (response.text || '').trim();
  const text = sanitizePersonaText(rawReply);
  if (!text) {
    throw new Error('Assistant returned an empty reply.');
  }
  return text;
}

function cleanTextForFemaleSpeech(rawText: string, includePromo = false): string {
  return buildVoiceSpeechWithPromo(rawText, includePromo);
}

export interface JarvisVoiceResult {
  buffer: Buffer;
  mimetype: string;
  ptt: boolean;
  seconds?: number;
  waveform?: Uint8Array;
  provider: 'elevenlabs' | 'gemini';
  voiceId: string;
  fallbackTriggered?: boolean;
  voiceErrorReason?: string;
}

async function callElevenLabsTtsApi(
  speechText: string,
  voiceId: string,
  apiKey: string
): Promise<Response> {
  const nativeProfile = await fetchElevenLabsNativeVoiceSettings(voiceId, apiKey);
  const voiceSettings = buildSpeakerLockedVoiceSettings(nativeProfile);

  const endpoint = `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`;
  return fetch(endpoint, {
    method: 'POST',
    headers: {
      'xi-api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'audio/mpeg',
    },
    body: JSON.stringify({
      text: speechText,
      model_id: 'eleven_multilingual_v2',
      voice_settings: voiceSettings,
    }),
    signal: AbortSignal.timeout(30_000),
  });
}

export async function synthesizeJarvisFemaleVoice(
  replyText: string,
  opts: { includePromo?: boolean } = {}
): Promise<JarvisVoiceResult | null> {
  const speechText = cleanTextForFemaleSpeech(replyText, Boolean(opts.includePromo));
  if (!speechText) return null;

  const elevenKey = resolveElevenLabsApiKey();
  const preferredVoiceId = resolveJarvisVoiceId();

  let rawAudioBuffer: Buffer | null = null;
  let audioExt: 'mp3' | 'wav' = 'mp3';
  let usedProvider: 'elevenlabs' | 'gemini' = 'elevenlabs';
  let usedVoiceId = preferredVoiceId;
  let fallbackTriggered = false;
  let elevenErrorMessage = '';
  let elevenStatus: ReturnType<typeof classifyElevenLabsHttpError>['status'] | null = null;
  let elevenHttpStatus: number | null = null;

  if (elevenKey) {
    try {
      let res = await callElevenLabsTtsApi(speechText, preferredVoiceId, elevenKey);

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const classified = classifyElevenLabsHttpError(res.status, errBody, preferredVoiceId);
        elevenErrorMessage = classified.message;
        elevenStatus = classified.status;
        elevenHttpStatus = res.status;
        logger.warn('assistant', classified.message);

        if (
          (res.status === 402 || res.status === 404) &&
          preferredVoiceId !== PREMADE_FEMALE_FALLBACK_VOICE_ID
        ) {
          fallbackTriggered = true;
          usedVoiceId = PREMADE_FEMALE_FALLBACK_VOICE_ID;
          res = await callElevenLabsTtsApi(speechText, PREMADE_FEMALE_FALLBACK_VOICE_ID, elevenKey);
        }
      }

      if (res.ok) {
        const arr = await res.arrayBuffer();
        const buf = Buffer.from(arr);
        if (buf.length > 0) {
          rawAudioBuffer = buf;
          audioExt = 'mp3';
          usedProvider = 'elevenlabs';
          recordVoiceDiagnostic({
            status: fallbackTriggered && elevenStatus ? elevenStatus : 'ok',
            requestedVoiceId: preferredVoiceId,
            actualVoiceId: usedVoiceId,
            actualProvider: 'elevenlabs',
            fallbackTriggered,
            httpStatus: fallbackTriggered ? elevenHttpStatus : 200,
            message: fallbackTriggered
              ? elevenErrorMessage
              : `Voice ID ${usedVoiceId} synthesized audio cleanly via ElevenLabs.`,
          });
        }
      } else if (fallbackTriggered) {
        const fbErr = await res.text().catch(() => '');
        logger.warn(
          'assistant',
          `ElevenLabs premade fallback (${usedVoiceId}) returned HTTP ${res.status}: ${fbErr.slice(0, 180) || res.statusText}`
        );
      }
    } catch (elErr) {
      elevenErrorMessage = `ElevenLabs TTS request failed: ${(elErr as Error).message}`;
      elevenStatus = 'error';
      logger.warn('assistant', elevenErrorMessage);
    }
  } else {
    elevenStatus = 'missing_key';
    elevenErrorMessage = 'ELEVENLABS_API_KEY is not configured.';
  }

  // Fallback to Gemini realistic female TTS if ElevenLabs failed or key is missing
  if (!rawAudioBuffer && isGeminiConfigured()) {
    try {
      const wavBuf = await synthesizePakistaniFemaleTts(speechText);
      if (wavBuf.length > 0) {
        rawAudioBuffer = wavBuf;
        audioExt = 'wav';
        usedProvider = 'gemini';
        usedVoiceId = 'Kore';
        fallbackTriggered = true;
        recordVoiceDiagnostic({
          status: elevenStatus || 'missing_key',
          requestedVoiceId: preferredVoiceId,
          actualVoiceId: 'Kore',
          actualProvider: 'gemini',
          fallbackTriggered: true,
          httpStatus: elevenHttpStatus,
          message:
            elevenErrorMessage ||
            `ELEVENLABS_API_KEY not set — falling back to Gemini female voice (Kore) instead of ${preferredVoiceId}.`,
        });
      }
    } catch (gemTtsErr) {
      logger.warn('assistant', `Gemini female TTS fallback failed: ${(gemTtsErr as Error).message}`);
    }
  }

  if (!rawAudioBuffer) {
    if (elevenStatus) {
      recordVoiceDiagnostic({
        status: elevenStatus,
        requestedVoiceId: preferredVoiceId,
        actualVoiceId: usedVoiceId,
        actualProvider: null,
        fallbackTriggered,
        httpStatus: elevenHttpStatus,
        message: elevenErrorMessage || 'No voice provider succeeded.',
      });
    }
    return null;
  }

  try {
    if (await isFfmpegAvailable()) {
      const voice = await convertAudioPartsToWhatsAppVoice([rawAudioBuffer], audioExt);
      return {
        buffer: voice.buffer,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        seconds: voice.seconds,
        waveform: voice.waveform,
        provider: usedProvider,
        voiceId: usedVoiceId,
        fallbackTriggered,
        ...(elevenErrorMessage ? { voiceErrorReason: elevenErrorMessage } : {}),
      };
    }
  } catch (ffmpegErr) {
    logger.warn('assistant', `FFmpeg OGG/Opus encode failed, sending raw audio: ${(ffmpegErr as Error).message}`);
  }

  return {
    buffer: rawAudioBuffer,
    mimetype: audioExt === 'mp3' ? 'audio/mpeg' : 'audio/wav',
    ptt: true,
    provider: usedProvider,
    voiceId: usedVoiceId,
    fallbackTriggered,
    ...(elevenErrorMessage ? { voiceErrorReason: elevenErrorMessage } : {}),
  };
}

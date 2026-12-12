import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import ffmpegStatic from 'ffmpeg-static';
import { GoogleGenAI } from '@google/genai';
import { convertAudioPartsToWhatsAppVoice, isFfmpegAvailable } from './mediaHelper.ts';
import { isGeminiConfigured, resolveGeminiApiKey } from './geminiService.ts';
import { vipStore } from './vipStore.ts';
import { logger } from './logger.ts';

const execFileAsync = promisify(execFile);

const MAX_VOICE_INPUT_BYTES = 15 * 1024 * 1024; // 15 MB safety cap
const GENERATED_MSG_TTL_MS = 15 * 60 * 1000;

const generatedVoiceMsgIds = new Map<string, number>();
const convertedSourceMsgIds = new Map<string, number>();
const activeVoiceMsgLocks = new Set<string>();
const oneShotVoiceTriggers = new Map<string, { preset?: string; expiresAt: number }>();

const ONE_SHOT_TTL_MS = 3 * 60 * 1000;

export interface FemaleVoicePreset {
  id: string;
  label: string;
  description: string;
  elevenLabsId: string;
  geminiVoice: 'Kore' | 'Zephyr';
  geminiStyle: string;
}

export const FEMALE_VOICE_PRESETS: FemaleVoicePreset[] = [
  {
    id: 'aria',
    label: 'Aria / Sarah (Natural Warm Female)',
    description: 'Realistic warm expressive young woman voice',
    elevenLabsId: 'EXAVITQu4vr4xnSDxMaL',
    geminiVoice: 'Kore',
    geminiStyle:
      'Warm, expressive, realistic young adult woman speaking naturally with subtle breath pauses, authentic conversational rhythm, and clear articulation',
  },
  {
    id: 'rachel',
    label: 'Alice (Clear Studio Female)',
    description: 'Smooth clear realistic female voice',
    elevenLabsId: 'Xb7hH8MSUJpSbSDYk0k2',
    geminiVoice: 'Kore',
    geminiStyle:
      'Clear, composed, realistic adult woman speaking smoothly and confidently with natural everyday cadence',
  },
  {
    id: 'bella',
    label: 'Bella (Soft Expressive Female)',
    description: 'Soft affectionate warm female timbre',
    elevenLabsId: 'hpp4J3VqNfWAUOO0d1Us',
    geminiVoice: 'Zephyr',
    geminiStyle:
      'Soft, warm, affectionate young woman speaking gently with relaxed conversational pacing and natural emotional expression',
  },
  {
    id: 'urdu',
    label: 'Hira / Lily (Pakistani Female / Urdu & English)',
    description: 'Natural expressive fluency in Urdu, Roman Urdu & English',
    elevenLabsId: 'pFZP5JQG7iQjIQuC4Bku',
    geminiVoice: 'Kore',
    geminiStyle:
      'Warm, natural, expressive young Pakistani woman speaking Urdu, Roman Urdu, and English fluently with authentic Pakistani pronunciation and conversational cadence',
  },
  {
    id: 'soft',
    label: 'Matilda (Calm Soft-Spoken Female)',
    description: 'Calm, soothing, gentle female voice',
    elevenLabsId: 'XrExE9yKIg1WjnnlVkGX',
    geminiVoice: 'Zephyr',
    geminiStyle:
      'Calm, soothing, soft-spoken woman with gentle intonation and relaxed unhurried rhythm',
  },
  {
    id: 'sweet',
    label: 'Jessica (Bright Cheerful Female)',
    description: 'Lively bright conversational female voice',
    elevenLabsId: 'cgSgspJ2msm6clMCkdW9',
    geminiVoice: 'Zephyr',
    geminiStyle:
      'Cheerful, bright, lively young woman speaking warmly with friendly energy and natural conversational flow',
  },
  {
    id: 'laura',
    label: 'Laura (Expressive Sassy Female)',
    description: 'Young expressive lively female voice',
    elevenLabsId: 'FGY2WhTYpPnrIDTdsKH5',
    geminiVoice: 'Zephyr',
    geminiStyle:
      'Lively, confident young adult woman speaking naturally with expressive social media style warmth',
  },
];

const DEFAULT_PREMADE_ELEVENLABS_VOICE_ID = 'EXAVITQu4vr4xnSDxMaL';
export const DEFAULT_ELEVENLABS_VOICE_ID = 'hO2yZ8lxM3axUxL8OeKX';

export function isValidElevenLabsVoiceId(raw?: string | null): raw is string {
  const clean = String(raw || '').trim();
  return Boolean(
    clean &&
      clean !== 'YOUR_VOICE_ID' &&
      !clean.startsWith('MY_') &&
      /^[A-Za-z0-9_-]{10,60}$/.test(clean)
  );
}

export function resolveActiveElevenLabsVoiceId(): string {
  const dbVoiceId = vipStore.getRuntimeApiKeys().elevenLabsVoiceId;
  const candidates = [
    dbVoiceId,
    process.env.ELEVENLABS_VOICE_ID,
    process.env.ELEVENLABS_FEMALE_VOICE_ID,
  ];
  for (const raw of candidates) {
    if (isValidElevenLabsVoiceId(raw)) {
      return raw.trim();
    }
  }
  return DEFAULT_ELEVENLABS_VOICE_ID;
}

export type VoiceDiagnosticStatus =
  | 'untested'
  | 'ok'
  | 'paid_plan_required'
  | 'voice_not_found'
  | 'invalid_key'
  | 'quota_or_rate_limit'
  | 'missing_key'
  | 'error';

export interface VoiceDiagnosticState {
  status: VoiceDiagnosticStatus;
  requestedVoiceId: string;
  actualVoiceId: string;
  actualProvider: 'elevenlabs' | 'gemini' | 'google_tts' | null;
  fallbackTriggered: boolean;
  httpStatus: number | null;
  message: string;
  voiceName?: string;
  checkedAt: string | null;
}

let lastVoiceDiagnostic: VoiceDiagnosticState = {
  status: 'untested',
  requestedVoiceId: DEFAULT_ELEVENLABS_VOICE_ID,
  actualVoiceId: DEFAULT_ELEVENLABS_VOICE_ID,
  actualProvider: null,
  fallbackTriggered: false,
  httpStatus: null,
  message: 'Configured Voice ID has not been tested yet.',
  checkedAt: null,
};

export function getLastVoiceDiagnostic(): VoiceDiagnosticState {
  return {
    ...lastVoiceDiagnostic,
    requestedVoiceId:
      lastVoiceDiagnostic.status === 'untested'
        ? resolveActiveElevenLabsVoiceId()
        : lastVoiceDiagnostic.requestedVoiceId,
  };
}

export function recordVoiceDiagnostic(next: Omit<VoiceDiagnosticState, 'checkedAt'>): VoiceDiagnosticState {
  lastVoiceDiagnostic = {
    ...next,
    checkedAt: new Date().toISOString(),
  };
  return { ...lastVoiceDiagnostic };
}

interface ElevenLabsVoiceProfileCacheEntry {
  voiceName?: string;
  stability?: number;
  similarity_boost?: number;
  style?: number;
  use_speaker_boost?: boolean;
  fetchedAt: number;
}

const voiceProfileCache = new Map<string, ElevenLabsVoiceProfileCacheEntry>();

export async function fetchElevenLabsNativeVoiceSettings(
  voiceId: string,
  apiKey: string
): Promise<ElevenLabsVoiceProfileCacheEntry | null> {
  const cached = voiceProfileCache.get(voiceId);
  if (cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000) {
    return cached;
  }
  try {
    const res = await fetch(`https://api.elevenlabs.io/v1/voices/${encodeURIComponent(voiceId)}`, {
      headers: { 'xi-api-key': apiKey },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      const entry: ElevenLabsVoiceProfileCacheEntry = { fetchedAt: Date.now() };
      voiceProfileCache.set(voiceId, entry);
      return null;
    }
    const data = (await res.json()) as {
      name?: string;
      settings?: {
        stability?: number;
        similarity_boost?: number;
        style?: number;
        use_speaker_boost?: boolean;
      };
    };
    const entry: ElevenLabsVoiceProfileCacheEntry = {
      voiceName: typeof data.name === 'string' ? data.name : undefined,
      stability: typeof data.settings?.stability === 'number' ? data.settings.stability : undefined,
      similarity_boost:
        typeof data.settings?.similarity_boost === 'number' ? data.settings.similarity_boost : undefined,
      style: typeof data.settings?.style === 'number' ? data.settings.style : undefined,
      use_speaker_boost:
        typeof data.settings?.use_speaker_boost === 'boolean'
          ? data.settings.use_speaker_boost
          : undefined,
      fetchedAt: Date.now(),
    };
    voiceProfileCache.set(voiceId, entry);
    return entry;
  } catch {
    return null;
  }
}

export function buildSpeakerLockedVoiceSettings(native?: ElevenLabsVoiceProfileCacheEntry | null) {
  return {
    stability:
      typeof native?.stability === 'number'
        ? Math.max(0.35, Math.min(0.75, native.stability))
        : 0.5,
    similarity_boost:
      typeof native?.similarity_boost === 'number'
        ? Math.max(0.92, Math.min(1, native.similarity_boost))
        : 0.95,
    style: 0,
    use_speaker_boost: native?.use_speaker_boost ?? true,
  };
}

export function classifyElevenLabsHttpError(
  httpStatus: number,
  rawBody: string,
  voiceId: string
): {
  status: VoiceDiagnosticStatus;
  message: string;
} {
  let detailMsg = '';
  let detailCode = '';
  try {
    const parsed = JSON.parse(rawBody) as {
      detail?: { message?: string; code?: string; status?: string } | string;
    };
    if (typeof parsed?.detail === 'string') {
      detailMsg = parsed.detail;
    } else if (parsed?.detail) {
      detailMsg = parsed.detail.message || '';
      detailCode = parsed.detail.code || parsed.detail.status || '';
    }
  } catch {
    detailMsg = rawBody.slice(0, 220);
  }

  if (httpStatus === 402 || detailCode === 'paid_plan_required') {
    return {
      status: 'paid_plan_required',
      message: `ElevenLabs blocked Voice ID ${voiceId} (HTTP 402): ${
        detailMsg || 'Free ElevenLabs API keys cannot use shared Voice Library voices via the API.'
      } Upgrade your ElevenLabs plan or clone this voice into "My Voices" to hear this exact Voice ID.`,
    };
  }
  if (httpStatus === 404 || detailCode === 'voice_not_found') {
    return {
      status: 'voice_not_found',
      message: `ElevenLabs Voice ID ${voiceId} was not found on your account (HTTP 404). Make sure the exact case-sensitive ID exists and is added to "My Voices".`,
    };
  }
  if (httpStatus === 401) {
    return {
      status: 'invalid_key',
      message: `ElevenLabs API key was rejected or lacks TTS permission (HTTP 401): ${detailMsg || 'Unauthorized'}.`,
    };
  }
  if (httpStatus === 429) {
    return {
      status: 'quota_or_rate_limit',
      message: `ElevenLabs rate limit or character quota exceeded (HTTP 429): ${detailMsg || 'Rate limit hit'}.`,
    };
  }
  return {
    status: 'error',
    message: `ElevenLabs returned HTTP ${httpStatus} for ${voiceId}: ${detailMsg || 'Unknown API error'}.`,
  };
}

export async function verifyElevenLabsVoiceId(
  voiceIdOverride?: string,
  apiKeyOverride?: string
): Promise<VoiceDiagnosticState> {
  const voiceId = (voiceIdOverride || resolveActiveElevenLabsVoiceId()).trim();
  const apiKey = (apiKeyOverride || resolveElevenLabsApiKey()).trim();

  if (!apiKey) {
    return recordVoiceDiagnostic({
      status: 'missing_key',
      requestedVoiceId: voiceId,
      actualVoiceId: voiceId,
      actualProvider: null,
      fallbackTriggered: false,
      httpStatus: null,
      message: 'ELEVENLABS_API_KEY is not configured yet.',
    });
  }

  const profile = await fetchElevenLabsNativeVoiceSettings(voiceId, apiKey);
  const voiceSettings = buildSpeakerLockedVoiceSettings(profile);

  try {
    const res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: {
          'xi-api-key': apiKey,
          'Content-Type': 'application/json',
          Accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text: 'Salam.',
          model_id: 'eleven_multilingual_v2',
          voice_settings: voiceSettings,
        }),
        signal: AbortSignal.timeout(15_000),
      }
    );

    if (res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      return recordVoiceDiagnostic({
        status: 'ok',
        requestedVoiceId: voiceId,
        actualVoiceId: voiceId,
        actualProvider: 'elevenlabs',
        fallbackTriggered: false,
        httpStatus: 200,
        voiceName: profile?.voiceName,
        message: `Voice ID ${voiceId}${profile?.voiceName ? ` (${profile.voiceName})` : ''} is verified and speaking directly via ElevenLabs.`,
      });
    }

    const errText = await res.text().catch(() => '');
    const classified = classifyElevenLabsHttpError(res.status, errText, voiceId);
    return recordVoiceDiagnostic({
      status: classified.status,
      requestedVoiceId: voiceId,
      actualVoiceId: voiceId,
      actualProvider: null,
      fallbackTriggered: true,
      httpStatus: res.status,
      voiceName: profile?.voiceName,
      message: classified.message,
    });
  } catch (err) {
    return recordVoiceDiagnostic({
      status: 'error',
      requestedVoiceId: voiceId,
      actualVoiceId: voiceId,
      actualProvider: null,
      fallbackTriggered: false,
      httpStatus: null,
      message: `Could not reach ElevenLabs API: ${(err as Error).message}`,
    });
  }
}

function resolveFfmpegBin(): string {
  if (typeof ffmpegStatic === 'string' && ffmpegStatic && fs.existsSync(ffmpegStatic)) {
    return ffmpegStatic;
  }
  return 'ffmpeg';
}

export function resolveElevenLabsApiKey(): string {
  const dbKey = (vipStore.getRuntimeApiKeys().elevenLabsApiKey || '').trim();
  if (dbKey && dbKey.length >= 10 && !dbKey.startsWith('MY_')) {
    return dbKey;
  }
  const envKey = (process.env.ELEVENLABS_API_KEY || '').trim();
  if (envKey && envKey.length >= 10 && !envKey.startsWith('MY_')) {
    return envKey;
  }
  return '';
}

export function isElevenLabsConfigured(): boolean {
  return Boolean(resolveElevenLabsApiKey());
}

export function maskApiKeyPreview(rawKey?: string): string {
  const clean = String(rawKey || '').trim();
  if (!clean) return 'Not Set';
  if (clean.length <= 10) return '••••';
  return `${clean.slice(0, 6)}••••${clean.slice(-4)}`;
}

export function getVoiceConversionProviderSummary(): string {
  const hasEleven = isElevenLabsConfigured();
  const hasGemini = isGeminiConfigured();
  if (hasEleven && hasGemini) return 'ElevenLabs Speech-to-Speech (Primary) + Gemini AI Fallback';
  if (hasEleven) return 'ElevenLabs Speech-to-Speech (eleven_multilingual_sts_v2)';
  if (hasGemini) return 'Gemini AI Female Voice Pipeline (3.5-transcribe + 3.8-flash-tts)';
  return 'Not Configured (Use .voicechg setkey <key> or set ELEVENLABS_API_KEY / GEMINI_API_KEY)';
}

export function resolveFemalePreset(rawName?: string): {
  preset: FemaleVoicePreset;
  customElevenLabsId?: string;
} {
  const clean = String(rawName || '').trim();
  const lower = clean.toLowerCase();

  // Direct match to built-in preset IDs or aliases
  const matched =
    FEMALE_VOICE_PRESETS.find((p) => p.id === lower) ||
    (lower === 'pakistani' || lower === 'hira' || lower === 'pk' || lower === 'lily'
      ? FEMALE_VOICE_PRESETS.find((p) => p.id === 'urdu')
      : undefined) ||
    (lower === 'sarah' || lower === 'natural' || lower === 'default' || lower === 'female'
      ? FEMALE_VOICE_PRESETS.find((p) => p.id === 'aria')
      : undefined) ||
    (lower === 'alice'
      ? FEMALE_VOICE_PRESETS.find((p) => p.id === 'rachel')
      : undefined) ||
    (lower === 'matilda'
      ? FEMALE_VOICE_PRESETS.find((p) => p.id === 'soft')
      : undefined) ||
    (lower === 'jessica' || lower === 'gigi'
      ? FEMALE_VOICE_PRESETS.find((p) => p.id === 'sweet')
      : undefined);

  if (matched) {
    return { preset: matched };
  }

  // Allow custom ElevenLabs Voice ID (alphanumeric 10-60 chars, case-sensitive)
  if (isValidElevenLabsVoiceId(clean) && lower !== 'default') {
    return {
      preset: FEMALE_VOICE_PRESETS[0],
      customElevenLabsId: clean,
    };
  }

  return { preset: FEMALE_VOICE_PRESETS[0] };
}

export function markBotGeneratedVoiceMsgId(msgId?: string | null): void {
  const id = String(msgId || '').trim();
  if (!id) return;
  const now = Date.now();
  generatedVoiceMsgIds.set(id, now);
  if (generatedVoiceMsgIds.size > 400) {
    for (const [k, ts] of generatedVoiceMsgIds.entries()) {
      if (now - ts > GENERATED_MSG_TTL_MS) {
        generatedVoiceMsgIds.delete(k);
      }
    }
    while (generatedVoiceMsgIds.size > 400) {
      const oldest = generatedVoiceMsgIds.keys().next().value;
      if (!oldest) break;
      generatedVoiceMsgIds.delete(oldest);
    }
  }
}

export function isBotGeneratedVoiceMsgId(msgId?: string | null): boolean {
  const id = String(msgId || '').trim();
  if (!id) return false;
  const ts = generatedVoiceMsgIds.get(id);
  if (!ts) return false;
  if (Date.now() - ts > GENERATED_MSG_TTL_MS) {
    generatedVoiceMsgIds.delete(id);
    return false;
  }
  return true;
}

export function tryLockVoiceChgMsg(msgId?: string | null): boolean {
  const id = String(msgId || '').trim();
  if (!id) return true;
  if (activeVoiceMsgLocks.has(id)) return false;
  activeVoiceMsgLocks.add(id);
  return true;
}

export function releaseVoiceChgMsg(msgId?: string | null): void {
  const id = String(msgId || '').trim();
  if (!id) return;
  activeVoiceMsgLocks.delete(id);
}

export function markVoiceChgSourceReplyHandled(sourceMsgId?: string | null): void {
  const id = String(sourceMsgId || '').trim();
  if (!id) return;
  convertedSourceMsgIds.set(id, Date.now());
  if (convertedSourceMsgIds.size > 400) {
    const oldest = convertedSourceMsgIds.keys().next().value;
    if (oldest) convertedSourceMsgIds.delete(oldest);
  }
}

export function isReplyToConvertedVoiceSource(quotedStanzaId?: string | null): boolean {
  const id = String(quotedStanzaId || '').trim();
  if (!id) return false;
  const ts = convertedSourceMsgIds.get(id);
  if (!ts) return false;
  if (Date.now() - ts > GENERATED_MSG_TTL_MS) {
    convertedSourceMsgIds.delete(id);
    return false;
  }
  return true;
}

export function armOneShotVoiceChg(chatCandidates: string[], preset?: string): void {
  const expiresAt = Date.now() + ONE_SHOT_TTL_MS;
  for (const raw of chatCandidates) {
    const key = String(raw || '').trim();
    if (!key) continue;
    oneShotVoiceTriggers.set(key, { preset, expiresAt });
  }
}

export function consumeOneShotVoiceChg(chatCandidates: string[]): { matched: boolean; preset?: string } {
  const now = Date.now();
  for (const raw of chatCandidates) {
    const key = String(raw || '').trim();
    if (!key) continue;
    const hit = oneShotVoiceTriggers.get(key);
    if (!hit) continue;
    for (const k of chatCandidates) {
      if (k) oneShotVoiceTriggers.delete(k);
    }
    if (hit.expiresAt > now) {
      return { matched: true, preset: hit.preset };
    }
  }
  return { matched: false };
}

async function normalizeInputAudioToMp3(
  inputBuffer: Buffer,
  mimeHint?: string
): Promise<{ buffer: Buffer; mimeType: string; ext: 'mp3' | 'ogg' | 'wav' | 'm4a' }> {
  const mt = String(mimeHint || '').toLowerCase();
  const inExt = mt.includes('ogg') || mt.includes('opus')
    ? 'ogg'
    : mt.includes('wav')
      ? 'wav'
      : mt.includes('mp4') || mt.includes('m4a') || mt.includes('aac')
        ? 'm4a'
        : mt.includes('webm')
          ? 'webm'
          : 'mp3';

  if (!(await isFfmpegAvailable())) {
    const safeExt = inExt === 'webm' ? 'ogg' : inExt;
    return {
      buffer: inputBuffer,
      mimeType: safeExt === 'ogg' ? 'audio/ogg' : safeExt === 'wav' ? 'audio/wav' : safeExt === 'm4a' ? 'audio/mp4' : 'audio/mp3',
      ext: safeExt,
    };
  }

  const bin = resolveFfmpegBin();
  const tmpDir = os.tmpdir();
  const id = `fkmd_vc_in_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const inPath = path.join(tmpDir, `${id}.${inExt}`);
  const outPath = path.join(tmpDir, `${id}.mp3`);

  try {
    await fs.promises.writeFile(inPath, inputBuffer);
    await execFileAsync(
      bin,
      [
        '-y',
        '-i', inPath,
        '-vn',
        '-c:a', 'libmp3lame',
        '-b:a', '128k',
        '-ar', '44100',
        '-ac', '1',
        outPath,
      ],
      { timeout: 25_000 }
    );
    const outBuf = await fs.promises.readFile(outPath);
    if (outBuf.length > 0) {
      return { buffer: outBuf, mimeType: 'audio/mp3', ext: 'mp3' };
    }
  } finally {
    await fs.promises.unlink(inPath).catch(() => {});
    await fs.promises.unlink(outPath).catch(() => {});
  }

  return { buffer: inputBuffer, mimeType: 'audio/mp3', ext: 'mp3' };
}

async function requestElevenLabsSts(
  mp3Buffer: Buffer,
  voiceId: string,
  apiKey: string
): Promise<Response> {
  const nativeProfile = await fetchElevenLabsNativeVoiceSettings(voiceId, apiKey);
  const voiceSettings = buildSpeakerLockedVoiceSettings(nativeProfile);

  const form = new FormData();
  form.append('audio', new Blob([new Uint8Array(mp3Buffer)], { type: 'audio/mpeg' }), 'voice_note.mp3');
  form.append('model_id', 'eleven_multilingual_sts_v2');
  form.append('voice_settings', JSON.stringify(voiceSettings));
  form.append('remove_background_noise', 'true');

  const endpoint = `https://api.elevenlabs.io/v1/speech-to-speech/${encodeURIComponent(voiceId)}?output_format=mp3_44100_128`;
  return fetch(endpoint, {
    method: 'POST',
    headers: {
      'xi-api-key': apiKey,
      Accept: 'audio/mpeg',
    },
    body: form,
    signal: AbortSignal.timeout(45_000),
  });
}

async function convertViaElevenLabsSts(
  mp3Buffer: Buffer,
  voiceId: string
): Promise<{
  audioBuffer: Buffer;
  ext: 'mp3';
  usedVoiceId: string;
  fallbackReason?: string;
}> {
  const apiKey = resolveElevenLabsApiKey();
  if (!apiKey) {
    throw new Error('ELEVENLABS_API_KEY is not configured.');
  }

  let usedVoiceId = voiceId;
  let fallbackReason: string | undefined;
  let res = await requestElevenLabsSts(mp3Buffer, voiceId, apiKey);

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const classified = classifyElevenLabsHttpError(res.status, errText, voiceId);
    if (
      (res.status === 402 || res.status === 404) &&
      voiceId !== DEFAULT_PREMADE_ELEVENLABS_VOICE_ID
    ) {
      logger.warn('voicechg', classified.message);
      fallbackReason = classified.message;
      usedVoiceId = DEFAULT_PREMADE_ELEVENLABS_VOICE_ID;
      const fallbackRes = await requestElevenLabsSts(
        mp3Buffer,
        DEFAULT_PREMADE_ELEVENLABS_VOICE_ID,
        apiKey
      );
      if (!fallbackRes.ok) {
        const fbErr = await fallbackRes.text().catch(() => '');
        recordVoiceDiagnostic({
          status: classified.status,
          requestedVoiceId: voiceId,
          actualVoiceId: usedVoiceId,
          actualProvider: null,
          fallbackTriggered: true,
          httpStatus: res.status,
          message: classified.message,
        });
        throw new Error(
          `ElevenLabs STS error (HTTP ${fallbackRes.status}): ${fbErr.slice(0, 220) || fallbackRes.statusText}`
        );
      }
      const arr = await fallbackRes.arrayBuffer();
      const out = Buffer.from(arr);
      if (out.length === 0) {
        throw new Error('ElevenLabs STS returned an empty audio stream.');
      }
      recordVoiceDiagnostic({
        status: classified.status,
        requestedVoiceId: voiceId,
        actualVoiceId: usedVoiceId,
        actualProvider: 'elevenlabs',
        fallbackTriggered: true,
        httpStatus: res.status,
        message: classified.message,
      });
      return { audioBuffer: out, ext: 'mp3', usedVoiceId, fallbackReason };
    }

    recordVoiceDiagnostic({
      status: classified.status,
      requestedVoiceId: voiceId,
      actualVoiceId: voiceId,
      actualProvider: null,
      fallbackTriggered: false,
      httpStatus: res.status,
      message: classified.message,
    });
    throw new Error(classified.message);
  }

  const arr = await res.arrayBuffer();
  const out = Buffer.from(arr);
  if (out.length === 0) {
    throw new Error('ElevenLabs STS returned an empty audio stream.');
  }
  recordVoiceDiagnostic({
    status: 'ok',
    requestedVoiceId: voiceId,
    actualVoiceId: usedVoiceId,
    actualProvider: 'elevenlabs',
    fallbackTriggered: false,
    httpStatus: 200,
    message: `Voice ID ${usedVoiceId} converted audio via ElevenLabs STS.`,
  });
  return { audioBuffer: out, ext: 'mp3', usedVoiceId };
}

function getGeminiVoiceClient(): GoogleGenAI {
  const apiKey = resolveGeminiApiKey();
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function convertViaGeminiFemalePipeline(
  mp3Buffer: Buffer,
  mimeType: string,
  preset: FemaleVoicePreset
): Promise<{ audioBuffer: Buffer; ext: 'wav'; transcript: string }> {
  const ai = getGeminiVoiceClient();

  const audioPart = {
    inlineData: {
      mimeType: mimeType === 'audio/mp3' ? 'audio/mp3' : mimeType,
      data: mp3Buffer.toString('base64'),
    },
  };
  const promptPart = {
    text: 'Transcribe the spoken words accurately verbatim in the original spoken language (English, Urdu, Roman Urdu, Hindi, or mixed). Preserve natural pauses and punctuation. Output only the spoken transcript with no labels or commentary.',
  };

  // 1. Transcribe spoken voice note cleanly (gemini-3.5-transcribe primary, gemini-2.5-flash fallback)
  let transcript = '';
  for (const model of ['gemini-3.5-transcribe', 'gemini-2.5-flash']) {
    try {
      const transcribeRes = await ai.models.generateContent({
        model,
        contents: {
          parts: [audioPart, promptPart],
        },
      });
      transcript = (transcribeRes.text || '').trim().slice(0, 1200);
      if (transcript) break;
    } catch (err) {
      logger.warn('voicechg', `Gemini transcription (${model}) error: ${(err as Error).message}`);
    }
  }

  if (!transcript) {
    throw new Error('Could not recognize spoken words from that voice note.');
  }

  // 2. Synthesize realistic female speech preserving natural conversational cadence via Gemini 3.8 TTS
  const ttsRes = await ai.models.generateContent({
    model: 'gemini-3.8-flash-tts',
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: transcript,
            speechMetadata: {
              style: preset.geminiStyle,
            },
          },
        ],
      },
    ],
    config: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: preset.geminiVoice },
        },
      },
    },
  });

  const base64Audio = ttsRes.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
  if (!base64Audio) {
    throw new Error('Female voice synthesis model did not return audio data.');
  }

  const wavBuffer = Buffer.from(base64Audio, 'base64');
  if (wavBuffer.length === 0) {
    throw new Error('Female voice synthesis returned empty WAV audio.');
  }

  return { audioBuffer: wavBuffer, ext: 'wav', transcript };
}

export interface ConvertedFemaleVoiceResult {
  buffer: Buffer;
  mimetype: 'audio/ogg; codecs=opus';
  ptt: true;
  seconds: number;
  waveform: Uint8Array;
  provider: 'elevenlabs' | 'gemini';
  presetId: string;
  presetLabel: string;
  voiceIdUsed?: string;
  fallbackReason?: string;
  transcript?: string;
}

export async function convertVoiceNoteToFemaleVoice(params: {
  audioBuffer: Buffer;
  inputMimeType?: string;
  presetName?: string;
  explicitPresetRequested?: boolean;
}): Promise<ConvertedFemaleVoiceResult> {
  if (!params.audioBuffer || params.audioBuffer.length === 0) {
    throw new Error('Voice note audio buffer is empty.');
  }
  if (params.audioBuffer.length > MAX_VOICE_INPUT_BYTES) {
    throw new Error('Voice note exceeds the 15 MB conversion limit.');
  }

  const hasEleven = isElevenLabsConfigured();
  const hasGemini = isGeminiConfigured();
  if (!hasEleven && !hasGemini) {
    throw new Error(
      'Voice conversion API is not configured. Set ELEVENLABS_API_KEY (or GEMINI_API_KEY) in server environment variables.'
    );
  }

  const { preset, customElevenLabsId } = resolveFemalePreset(params.presetName);
  const activeVoiceOverride = resolveActiveElevenLabsVoiceId();
  const isDefaultSelection =
    !params.explicitPresetRequested ||
    !params.presetName ||
    params.presetName.trim().toLowerCase() === 'default';
  const targetElevenLabsVoiceId =
    customElevenLabsId || (isDefaultSelection ? activeVoiceOverride : preset.elevenLabsId);

  const normalized = await normalizeInputAudioToMp3(params.audioBuffer, params.inputMimeType);

  let rawOutputBuffer: Buffer | null = null;
  let rawOutputExt: 'mp3' | 'wav' = 'mp3';
  let provider: 'elevenlabs' | 'gemini' = 'elevenlabs';
  let usedVoiceId: string = targetElevenLabsVoiceId;
  let fallbackReason: string | undefined;
  let transcript: string | undefined;
  let primaryError: Error | null = null;

  if (hasEleven) {
    try {
      const sts = await convertViaElevenLabsSts(normalized.buffer, targetElevenLabsVoiceId);
      rawOutputBuffer = sts.audioBuffer;
      rawOutputExt = sts.ext;
      provider = 'elevenlabs';
      usedVoiceId = sts.usedVoiceId;
      fallbackReason = sts.fallbackReason;
    } catch (err) {
      primaryError = err as Error;
      logger.warn('voicechg', `ElevenLabs STS failed, checking fallback: ${primaryError.message}`);
    }
  }

  if (!rawOutputBuffer && hasGemini) {
    const geminiOut = await convertViaGeminiFemalePipeline(
      normalized.buffer,
      normalized.mimeType,
      preset
    );
    rawOutputBuffer = geminiOut.audioBuffer;
    rawOutputExt = geminiOut.ext;
    provider = 'gemini';
    usedVoiceId = preset.geminiVoice;
    fallbackReason = primaryError?.message;
    transcript = geminiOut.transcript;
  }

  if (!rawOutputBuffer) {
    throw primaryError || new Error('Voice conversion failed: no active voice synthesis provider succeeded.');
  }

  const hasFfmpeg = await isFfmpegAvailable();
  if (!hasFfmpeg) {
    throw new Error('FFmpeg is required to encode converted audio into WhatsApp OGG/Opus PTT voice note.');
  }

  const pttVoice = await convertAudioPartsToWhatsAppVoice([rawOutputBuffer], rawOutputExt);

  const label = fallbackReason
    ? `Fallback (${usedVoiceId})`
    : customElevenLabsId || isDefaultSelection
      ? `Voice ID (${usedVoiceId})`
      : preset.label;

  return {
    buffer: pttVoice.buffer,
    mimetype: 'audio/ogg; codecs=opus',
    ptt: true,
    seconds: pttVoice.seconds,
    waveform: pttVoice.waveform,
    provider,
    presetId: usedVoiceId,
    presetLabel: label,
    voiceIdUsed: usedVoiceId,
    ...(fallbackReason ? { fallbackReason } : {}),
    ...(transcript ? { transcript } : {}),
  };
}

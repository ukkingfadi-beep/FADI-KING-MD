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

  // Allow custom ElevenLabs Voice ID (alphanumeric 16-40 chars)
  if (/^[A-Za-z0-9_-]{16,40}$/.test(clean)) {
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
  const form = new FormData();
  form.append('audio', new Blob([new Uint8Array(mp3Buffer)], { type: 'audio/mpeg' }), 'voice_note.mp3');
  form.append('model_id', 'eleven_multilingual_sts_v2');
  form.append(
    'voice_settings',
    JSON.stringify({
      stability: 0.45,
      similarity_boost: 0.85,
      style: 0.35,
      use_speaker_boost: true,
    })
  );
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
): Promise<{ audioBuffer: Buffer; ext: 'mp3' }> {
  const apiKey = resolveElevenLabsApiKey();
  if (!apiKey) {
    throw new Error('ELEVENLABS_API_KEY is not configured.');
  }

  let res = await requestElevenLabsSts(mp3Buffer, voiceId, apiKey);
  if (
    (res.status === 402 || res.status === 404) &&
    voiceId !== DEFAULT_PREMADE_ELEVENLABS_VOICE_ID
  ) {
    logger.warn(
      'voicechg',
      `ElevenLabs voice ${voiceId} returned HTTP ${res.status}; retrying with premade female voice ${DEFAULT_PREMADE_ELEVENLABS_VOICE_ID}`
    );
    res = await requestElevenLabsSts(mp3Buffer, DEFAULT_PREMADE_ELEVENLABS_VOICE_ID, apiKey);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`ElevenLabs STS error (HTTP ${res.status}): ${errText.slice(0, 220) || res.statusText}`);
  }

  const arr = await res.arrayBuffer();
  const out = Buffer.from(arr);
  if (out.length === 0) {
    throw new Error('ElevenLabs STS returned an empty audio stream.');
  }
  return { audioBuffer: out, ext: 'mp3' };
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
  const dbVoiceOverride = (vipStore.getRuntimeApiKeys().elevenLabsVoiceId || '').trim();
  const envVoiceOverride = (
    process.env.ELEVENLABS_FEMALE_VOICE_ID ||
    process.env.ELEVENLABS_VOICE_ID ||
    ''
  ).trim();
  const voiceOverride = dbVoiceOverride || envVoiceOverride;
  const targetElevenLabsVoiceId =
    customElevenLabsId ||
    (!params.explicitPresetRequested && voiceOverride ? voiceOverride : preset.elevenLabsId);

  const normalized = await normalizeInputAudioToMp3(params.audioBuffer, params.inputMimeType);

  let rawOutputBuffer: Buffer | null = null;
  let rawOutputExt: 'mp3' | 'wav' = 'mp3';
  let provider: 'elevenlabs' | 'gemini' = 'elevenlabs';
  let transcript: string | undefined;
  let primaryError: Error | null = null;

  if (hasEleven) {
    try {
      const sts = await convertViaElevenLabsSts(normalized.buffer, targetElevenLabsVoiceId);
      rawOutputBuffer = sts.audioBuffer;
      rawOutputExt = sts.ext;
      provider = 'elevenlabs';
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

  return {
    buffer: pttVoice.buffer,
    mimetype: 'audio/ogg; codecs=opus',
    ptt: true,
    seconds: pttVoice.seconds,
    waveform: pttVoice.waveform,
    provider,
    presetId: customElevenLabsId || preset.id,
    presetLabel: customElevenLabsId ? `Custom (${customElevenLabsId.slice(0, 8)}…)` : preset.label,
    ...(transcript ? { transcript } : {}),
  };
}

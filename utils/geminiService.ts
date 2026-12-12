import { GoogleGenAI } from '@google/genai';
import { vipStore } from './vipStore.ts';

function readRawGeminiKey(): string {
  const dbKey = (vipStore.getRuntimeApiKeys().geminiApiKey || '').trim();
  if (dbKey && dbKey !== 'MY_GEMINI_API_KEY') {
    return dbKey;
  }
  const envKey = (process.env.GEMINI_API_KEY || '').trim();
  if (envKey && envKey !== 'MY_GEMINI_API_KEY') {
    return envKey;
  }
  return '';
}

export function resolveGeminiApiKey(): string {
  const key = readRawGeminiKey();
  if (!key) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }
  return key;
}

export function isGeminiConfigured(): boolean {
  return Boolean(readRawGeminiKey());
}

function getGeminiClient(): GoogleGenAI {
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

export interface AiChatReplyOptions {
  senderName?: string;
  quotedText?: string;
  recentContext?: string;
  imageBuffer?: Buffer;
  imageMimeType?: string;
  isGroup?: boolean;
  isAutoReply?: boolean;
}

export async function generateAiChatReply(
  userMessage: string,
  senderNameOrOptions: string | AiChatReplyOptions = 'Friend'
): Promise<string> {
  const ai = getGeminiClient();
  const opts: AiChatReplyOptions =
    typeof senderNameOrOptions === 'string'
      ? { senderName: senderNameOrOptions }
      : senderNameOrOptions || {};
  const senderName = (opts.senderName || 'Friend').trim() || 'Friend';
  const prompt = userMessage.trim().slice(0, 2500);
  if (!prompt && !opts.imageBuffer && !opts.quotedText) {
    throw new Error('Empty message for AI reply.');
  }

  const contextSections: string[] = [];
  if (opts.recentContext?.trim()) {
    contextSections.push(`Recent conversation context:\n${opts.recentContext.trim().slice(0, 1500)}`);
  }
  if (opts.quotedText?.trim()) {
    contextSections.push(`Replied/quoted message:\n"${opts.quotedText.trim().slice(0, 800)}"`);
  }
  contextSections.push(
    prompt
      ? `${senderName}: ${prompt}`
      : `${senderName} shared an image or quoted message. Explain or answer it helpfully.`
  );

  const parts: Array<
    { text: string } | { inlineData: { mimeType: string; data: string } }
  > = [];
  if (opts.imageBuffer && opts.imageBuffer.length > 0) {
    parts.push({
      inlineData: {
        mimeType: opts.imageMimeType || 'image/jpeg',
        data: opts.imageBuffer.toString('base64'),
      },
    });
  }
  parts.push({ text: contextSections.join('\n\n') });

  const conversationalGroupRule = opts.isGroup || opts.isAutoReply
    ? ' You are replying automatically in an activated WhatsApp chat: keep a warm, polite, natural conversational tone (usually 1-3 concise sentences unless detailed steps are requested), and do not invent @mentions.'
    : '';

  const systemInstruction =
    `You are the official digital assistant bot created and developed by Fadi King (فادی کنگ) on WhatsApp.${conversationalGroupRule} STRICT IDENTITY RULE: Never reveal or mention the name "Jarvis", "Gemini", "ChatGPT", "Claude", or any other AI persona name. Always speak and reply in natural, polite, friendly Pakistani Urdu (Urdu script by default, or clean Roman Urdu if the user specifically wrote in Roman Urdu). Answer every question accurately and helpfully—general knowledge, math, science, study/homework, coding, tech, Islamic questions, translations, writing, recipes, advice, and everyday chat. Keep formatting clean for WhatsApp.`;

  const callModel = async (model: string) =>
    ai.models.generateContent({
      model,
      contents: [
        {
          role: 'user',
          parts,
        },
      ],
      config: {
        systemInstruction,
      },
    });

  let response;
  try {
    response = await callModel('gemini-4-hydrogen');
  } catch {
    try {
      response = await callModel('gemini-3.1-flash-lite');
    } catch (err) {
      const msg = String((err as Error)?.message || err || '');
      if (/503|UNAVAILABLE|high demand|overloaded|timed out/i.test(msg)) {
        await new Promise((r) => setTimeout(r, 1200));
        response = await callModel('gemini-3.1-flash-lite');
      } else {
        throw err;
      }
    }
  }

  const text = (response.text || '').trim();
  if (!text) {
    throw new Error('AI model returned an empty response.');
  }
  return text;
}

export async function synthesizePakistaniFemaleTts(rawText: string): Promise<Buffer> {
  const ai = getGeminiClient();
  const cleanText = rawText.trim().slice(0, 1200);
  if (!cleanText) {
    throw new Error('Text is required for TTS synthesis.');
  }

  const response = await ai.models.generateContent({
    model: 'gemini-3.8-flash-tts',
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: cleanText,
            speechMetadata: {
              style:
                'Warm, natural, expressive young Pakistani woman speaking Urdu, Roman Urdu, and English fluently with authentic Pakistani pronunciation and clear conversational cadence',
            },
          },
        ],
      },
    ],
    config: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: 'Kore' },
        },
      },
    },
  });

  const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
  if (!base64Audio) {
    throw new Error('Gemini TTS did not return audio data.');
  }
  return Buffer.from(base64Audio, 'base64');
}

export async function synthesizeAlternateMaleTts(rawText: string): Promise<Buffer> {
  const ai = getGeminiClient();
  const cleanText = rawText.trim().slice(0, 650);
  if (!cleanText) {
    throw new Error('Text is required for TTS2 synthesis.');
  }

  const response = await ai.models.generateContent({
    model: 'gemini-3.8-flash-tts',
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: cleanText,
            speechMetadata: {
              style:
                'Confident, deep, clear male narrator voice fluent in Urdu, Roman Urdu, Arabic, and English with crisp studio articulation',
            },
          },
        ],
      },
    ],
    config: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: 'Fenrir' },
        },
      },
    },
  });

  const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
  if (!base64Audio) {
    throw new Error('Gemini TTS2 did not return audio data.');
  }
  return Buffer.from(base64Audio, 'base64');
}

async function runGeminiTextTask(systemInstruction: string, prompt: string): Promise<string> {
  const ai = getGeminiClient();
  const cleanPrompt = prompt.slice(0, 12_000);
  let response;
  try {
    response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: [{ role: 'user', parts: [{ text: cleanPrompt }] }],
      config: { systemInstruction },
    });
  } catch {
    response = await ai.models.generateContent({
      model: 'gemini-3.1-flash-lite',
      contents: [{ role: 'user', parts: [{ text: cleanPrompt }] }],
      config: { systemInstruction },
    });
  }
  const text = (response.text || '').trim();
  if (!text) {
    throw new Error('AI model returned an empty response.');
  }
  return text;
}

export async function generateFactCheckReply(claim: string): Promise<string> {
  return runGeminiTextTask(
    'You are an objective fact-checker for WhatsApp chats. Evaluate the claim clearly using WhatsApp markdown. Start with a bold Verdict (Likely True / Misleading / False / Needs Context / Unverified), then give 2-3 concise bullet points explaining why and noting any misinformation risks. Keep total output under 180 words.',
    `Fact-check this claim:\n${claim}`
  );
}

export async function generateGroupSummary(transcript: string, msgCount: number): Promise<string> {
  return runGeminiTextTask(
    'You summarize WhatsApp group chat conversations clearly in concise bullet points. Highlight main topics discussed, key decisions/questions, and important updates. Match the dominant language (English/Urdu/Roman Urdu) and keep total output under 220 words.',
    `Summarize these recent ${msgCount} group messages:\n\n${transcript}`
  );
}

export async function generateGrammarCorrection(text: string): Promise<string> {
  return runGeminiTextTask(
    'You are an expert English and Urdu/Roman Urdu editor. Check the text for grammar, spelling, punctuation, and clarity. Return:\n1) *Corrected Version:* (clean corrected text)\n2) *Notes:* (1-3 short bullet points on key fixes made, or "No errors found" if already clean). Keep concise for WhatsApp.',
    `Check and correct grammar/spelling/phrasing:\n${text}`
  );
}

const ROAST_ANGLES: string[] = [
  'always starting a gym/diet tomorrow (Monday forever)',
  'saying "on my way / pohanch gaya" while still on the bed',
  '3 AM overthinking & philosophy mode in group chat',
  '2% phone battery panic without carrying a charger',
  'adding 15 items to online shopping cart and closing the app',
  'blue-ticking messages for 6 hours then replying "sorry sota raha"',
  'gully cricket self-proclaimed captain who blames the pitch or sun',
  '10-minute voice notes that could have been a two-word text',
  'selfie with 7 filters asking "natural lag raha hoon na?"',
  'ordering extra biryani / chai and claiming "aaj mood nahi khane ka"',
  'blaming ping/lag every time they lose in PUBG/FreeFire/Ludo',
  'opening the fridge 5 times expecting new food to appear',
  'studying only the night before exams with 4 cups of chai',
  'typing for 3 minutes straight only to send "hmm" or "acha"',
  'alarm set at 6:00, 6:05, 6:10, 6:15 and waking up at 11:30 AM',
  'giving everyone relationship & life advice while single/clueless',
  'forgetting why they walked into a room',
  'screenshot hoarder whose gallery has 12,000 memes and zero space',
  'acting busy like a CEO while scrolling reels for 5 hours',
  'taking 40 minutes to pick a WhatsApp DP or bio',
  'forgetting wallet/cash right when the chai bill arrives',
  'using GPS on a familiar road and still taking the wrong turn',
  'hairstyle fixing in every car side-mirror or shop window',
  'appearing in group chat only when drama or giveaway starts',
];

let roastAngleBag: number[] = [];
const recentRoastLines: string[] = [];

function pickNextRoastAngle(): string {
  if (roastAngleBag.length === 0) {
    roastAngleBag = ROAST_ANGLES.map((_, idx) => idx);
    for (let i = roastAngleBag.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [roastAngleBag[i], roastAngleBag[j]] = [roastAngleBag[j], roastAngleBag[i]];
    }
  }
  const idx = roastAngleBag.pop() ?? 0;
  return ROAST_ANGLES[idx];
}

export async function generatePlayfulRoast(targetName: string): Promise<string> {
  const ai = getGeminiClient();
  const angle = pickNextRoastAngle();
  const avoidSnippet =
    recentRoastLines.length > 0
      ? `\nStrictly DO NOT repeat, reuse, or paraphrase any of these recent jokes:\n- ${recentRoastLines.slice(-12).join('\n- ')}`
      : '';

  const prompt = [
    `Target friend: "${targetName}"`,
    `Assigned comedy angle (MUST base the roast on this specific angle): ${angle}`,
    `Write a fresh, punchy, hilarious 2-sentence playful roast in Roman Urdu / Desi WhatsApp group banter style (with 1-2 fitting emojis).`,
    `Avoid cliché "slow Wi-Fi" or "slow reply" jokes unless the assigned angle explicitly mentions them.`,
    avoidSnippet,
  ].join('\n');

  let response;
  try {
    response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: {
        systemInstruction:
          'You are a quick-witted WhatsApp group comedian fluent in Roman Urdu and English. Deliver sharp, relatable, clean, non-abusive playful roasts tailored to the assigned angle. Never use slurs, hate speech, profanity, or repeat generic clichés. Output ONLY the roast text without quotes or intro.',
      },
    });
  } catch {
    response = await ai.models.generateContent({
      model: 'gemini-3.1-flash-lite',
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      config: {
        systemInstruction:
          'You are a quick-witted WhatsApp group comedian fluent in Roman Urdu and English. Deliver sharp, relatable, clean, non-abusive playful roasts tailored to the assigned angle. Never use slurs, hate speech, profanity, or repeat generic clichés. Output ONLY the roast text without quotes or intro.',
      },
    });
  }

  const text = (response.text || '').trim();
  if (!text) {
    throw new Error('AI model returned an empty response.');
  }

  recentRoastLines.push(text.slice(0, 140));
  if (recentRoastLines.length > 50) {
    recentRoastLines.shift();
  }
  return text;
}

export async function generatePoetryReply(topicOrMood: string): Promise<string> {
  return runGeminiTextTask(
    'You are an eloquent poet fluent in Urdu shayari (both Urdu script and Roman Urdu) and English poetry. If the user writes in English or requests English poetry, write evocative English verse; otherwise write heartfelt, rhythmic Roman Urdu or Urdu shayari (4-6 lines) with a poetic title line. Format cleanly for WhatsApp without meta commentary.',
    `Write poetry/shayari matching this theme, mood, or request:\n${topicOrMood}`
  );
}

export async function generateBioOptionsReply(keywordsOrRole: string): Promise<string> {
  return runGeminiTextTask(
    'You craft stylish, concise, memorable profile bios for WhatsApp, Instagram, and TikTok. Return 4 distinct numbered bio options (1-2 short lines each) with tasteful emojis matching the user’s keywords/vibe (e.g., Clean/Minimal, Attitude, Creative, Aesthetic). Keep each bio under 140 characters and skip extra chatter.',
    `Generate 4 stylish social profile bios for these keywords/profile details:\n${keywordsOrRole}`
  );
}


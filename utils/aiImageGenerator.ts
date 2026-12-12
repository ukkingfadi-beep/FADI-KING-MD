import { GoogleGenAI, Type } from '@google/genai';
import { Resvg } from '@resvg/resvg-js';
import { resolveGeminiApiKey } from './geminiService.ts';
import { sanitizePersonaText } from './jarvisService.ts';
import { logger } from './logger.ts';
import { resolveBundledWelcomeFonts } from './mediaHelper.ts';

export type VisualAssetKind = 'dp' | 'logo' | 'image';

export interface ImageIntentResult {
  shouldGenerate: boolean;
  kind: VisualAssetKind;
  titleText: string;
  subtitleText: string;
  primaryColor: string;
  accentColor: string;
  visualPrompt: string;
  urduIntro: string;
}

const IMAGE_INTENT_HINT_REGEX =
  /\b(dp|profile\s*(?:pic|picture|photo|image)|avatar|pfp|logo|monogram|emblem|icon|banner|poster|thumbnail|wallpaper|image|photo|pic|picture|illustration|art|sketch|tasveer|tasweer|photo\s*bana|dp\s*bana|logo\s*bana|image\s*bana)\b/i;

const ACTION_VERB_HINT_REGEX =
  /\b(make|create|generate|design|draw|build|craft|render|bana|banao|banado|bana\s*do|bana\s*den|banwa|bhej|bhejo|chahiye|chaiye|ready\s*kar|prepare|bna|bnado|bna\s*do|تخلیق|بنا|بناؤ|بنا\s*دو|تصویر|لوگو|ڈی\s*پی)\b/i;

const URDU_VISUAL_KEYWORDS =
  /(?:ڈی\s*پی|پروفائل\s*پک|پروفائل\s*تصویر|لوگو|تصویر|پوسٹر|بینر|وال\s*پیپر|امیج)/;

function getClient(): GoogleGenAI {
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

function escapeXml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function normalizeHexColor(raw: unknown, fallback: string): string {
  const clean = String(raw || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(clean) ? clean : fallback;
}

function inferKindHeuristic(text: string): VisualAssetKind {
  if (/\b(dp|pfp|avatar|profile\s*(?:pic|picture|photo|image))\b|ڈی\s*پی|پروفائل/i.test(text)) {
    return 'dp';
  }
  if (/\b(logo|monogram|emblem|brand\s*mark)\b|لوگو/i.test(text)) {
    return 'logo';
  }
  return 'image';
}

export function mightBeImageRequest(userMessage: string): boolean {
  const clean = String(userMessage || '').trim();
  if (!clean || clean.length < 3) return false;
  const hasVisualNoun = IMAGE_INTENT_HINT_REGEX.test(clean) || URDU_VISUAL_KEYWORDS.test(clean);
  if (!hasVisualNoun) return false;
  if (ACTION_VERB_HINT_REGEX.test(clean)) return true;
  // Also catch concise direct requests like "Fadi King logo", "boy stylish dp", "Islamic calligraphy image"
  if (clean.split(/\s+/).length <= 8 && !/\?$/.test(clean)) return true;
  return false;
}

export async function detectAndParseImageIntent(userMessage: string): Promise<ImageIntentResult> {
  const clean = String(userMessage || '').trim();
  const heuristicKind = inferKindHeuristic(clean);

  const defaultNegative: ImageIntentResult = {
    shouldGenerate: false,
    kind: heuristicKind,
    titleText: 'FADI KING',
    subtitleText: 'OFFICIAL DESIGN',
    primaryColor: '#059669',
    accentColor: '#f59e0b',
    visualPrompt: clean,
    urduIntro: '',
  };

  if (!mightBeImageRequest(clean)) {
    return defaultNegative;
  }

  try {
    const ai = getClient();
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: `Analyze this WhatsApp user message and decide whether they are asking the bot to CREATE/GENERATE/MAKE a visual graphic (a DP / profile picture, logo, or custom image/poster/illustration).\n\nUser message: "${clean.slice(0, 800)}"\n\nReturn shouldGenerate=false if they are only asking a general question (e.g. "what is a logo?", "how do I change my WhatsApp DP?"). Return shouldGenerate=true if they want an actual DP, logo, banner, wallpaper, or image made/sent.`,
            },
          ],
        },
      ],
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            shouldGenerate: { type: Type.BOOLEAN },
            kind: { type: Type.STRING, enum: ['dp', 'logo', 'image'] },
            titleText: { type: Type.STRING },
            subtitleText: { type: Type.STRING },
            primaryColor: { type: Type.STRING },
            accentColor: { type: Type.STRING },
            visualPrompt: { type: Type.STRING },
            urduIntro: { type: Type.STRING },
          },
          required: [
            'shouldGenerate',
            'kind',
            'titleText',
            'subtitleText',
            'primaryColor',
            'accentColor',
            'visualPrompt',
            'urduIntro',
          ],
        },
        systemInstruction: [
          'You classify image creation requests for Fadi King Digital Assistant on WhatsApp.',
          'titleText should be clean Latin/ASCII letters (e.g. name, brand, or short 1-3 word title to display on the graphic; max 22 chars).',
          'subtitleText should be a crisp short tagline in Latin/ASCII letters (max 30 chars).',
          'primaryColor and accentColor must be valid 6-digit hex colors matching the user mood (e.g. #0f766e, #f59e0b, #e11d48, #2563eb).',
          'urduIntro must be 1 warm, polite sentence in natural Pakistani Urdu confirming that their requested DP, logo, or image has been created by Fadi King Digital Assistant (NEVER mention Jarvis, Gemini, or any AI model name).',
        ].join(' '),
      },
    });

    const parsed = JSON.parse(response.text || '{}') as Partial<ImageIntentResult>;
    const kind: VisualAssetKind =
      parsed.kind === 'dp' || parsed.kind === 'logo' || parsed.kind === 'image'
        ? parsed.kind
        : heuristicKind;
    const defaultUrduIntro =
      kind === 'dp'
        ? 'جی بالکل! آپ کی خوبصورت پروفائل ڈی پی تیار کر دی گئی ہے۔'
        : kind === 'logo'
          ? 'جی بالکل! آپ کا شاندار کسٹم لوگو تیار کر دیا گیا ہے۔'
          : 'جی بالکل! آپ کی فرمائش کے مطابق تصویر تیار کر دی گئی ہے۔';

    return {
      shouldGenerate: Boolean(parsed.shouldGenerate),
      kind,
      titleText: String(parsed.titleText || 'FADI KING').replace(/[^\x20-\x7E]/g, '').trim().slice(0, 22) || 'FADI KING',
      subtitleText: String(parsed.subtitleText || 'OFFICIAL EDITION').replace(/[^\x20-\x7E]/g, '').trim().slice(0, 30) || 'OFFICIAL EDITION',
      primaryColor: normalizeHexColor(parsed.primaryColor, '#10b981'),
      accentColor: normalizeHexColor(parsed.accentColor, '#f59e0b'),
      visualPrompt: String(parsed.visualPrompt || clean).trim().slice(0, 600),
      urduIntro: sanitizePersonaText(String(parsed.urduIntro || '')) || defaultUrduIntro,
    };
  } catch (err) {
    logger.warn('assistant', `Image intent parser fallback triggered: ${(err as Error).message}`);
    const fallbackAllowed = ACTION_VERB_HINT_REGEX.test(clean) && IMAGE_INTENT_HINT_REGEX.test(clean);
    return {
      ...defaultNegative,
      shouldGenerate: fallbackAllowed,
      kind: heuristicKind,
      urduIntro:
        heuristicKind === 'dp'
          ? 'جی بالکل! آپ کی خوبصورت پروفائل ڈی پی تیار کر دی گئی ہے۔'
          : heuristicKind === 'logo'
            ? 'جی بالکل! آپ کا شاندار کسٹم لوگو تیار کر دیا گیا ہے۔'
            : 'جی بالکل! آپ کی تصویر تیار کر دی گئی ہے۔',
    };
  }
}

function sanitizeGeneratedSvg(rawText: string): string | null {
  const stripped = String(rawText || '')
    .replace(/```(?:svg|xml|html)?/gi, '')
    .replace(/```/g, '')
    .trim();
  const match = stripped.match(/<svg[\s\S]*<\/svg>/i);
  if (!match) return null;

  let svg = match[0]
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(['"])[\s\S]*?\1/gi, '')
    .replace(/xlink:href\s*=\s*(['"])\s*https?:[\s\S]*?\1/gi, '')
    .replace(/href\s*=\s*(['"])\s*https?:[\s\S]*?\1/gi, '');

  if (!/xmlns\s*=/.test(svg)) {
    svg = svg.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (!/viewBox\s*=/.test(svg)) {
    svg = svg.replace(/^<svg\b/i, '<svg viewBox="0 0 1024 1024"');
  }
  if (!/\bwidth\s*=/.test(svg)) {
    svg = svg.replace(/^<svg\b/i, '<svg width="1024"');
  }
  if (!/\bheight\s*=/.test(svg)) {
    svg = svg.replace(/^<svg\b/i, '<svg height="1024"');
  }

  return svg;
}

function buildFallbackSvg(params: {
  kind: VisualAssetKind;
  titleText: string;
  subtitleText: string;
  primaryColor: string;
  accentColor: string;
}): string {
  const safeTitle = escapeXml(params.titleText.toUpperCase() || 'FADI KING');
  const safeSub = escapeXml(params.subtitleText.toUpperCase() || 'FADI KING CREATIVE STUDIO');
  const primary = normalizeHexColor(params.primaryColor, '#10b981');
  const accent = normalizeHexColor(params.accentColor, '#f59e0b');
  const initials = escapeXml(
    params.titleText
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0]?.toUpperCase() || '')
      .join('') || 'FK'
  );
  const titleSize = safeTitle.length > 14 ? 54 : safeTitle.length > 9 ? 66 : 78;

  if (params.kind === 'dp') {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <radialGradient id="dpBg" cx="50%" cy="42%" r="68%">
      <stop offset="0%" stop-color="${primary}" stop-opacity="0.35"/>
      <stop offset="55%" stop-color="#0b1322"/>
      <stop offset="100%" stop-color="#04070f"/>
    </radialGradient>
    <linearGradient id="dpRing" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${primary}"/>
      <stop offset="50%" stop-color="${accent}"/>
      <stop offset="100%" stop-color="${primary}"/>
    </linearGradient>
    <linearGradient id="crestGrad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="${accent}"/>
      <stop offset="100%" stop-color="${primary}"/>
    </linearGradient>
  </defs>
  <rect width="1024" height="1024" fill="url(#dpBg)"/>
  <circle cx="512" cy="512" r="445" fill="none" stroke="url(#dpRing)" stroke-width="14"/>
  <circle cx="512" cy="512" r="414" fill="#09101d" stroke="${accent}" stroke-opacity="0.35" stroke-width="3" stroke-dasharray="14 10"/>
  <circle cx="512" cy="512" r="365" fill="#0f172a" stroke="${primary}" stroke-opacity="0.55" stroke-width="4"/>
  <polygon points="512,176 558,256 628,208 602,298 422,298 396,208 466,256" fill="url(#crestGrad)"/>
  <text x="512" y="535" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="220" fill="#ffffff" letter-spacing="8">${initials}</text>
  <rect x="206" y="628" width="612" height="84" rx="42" fill="#060b16" stroke="url(#dpRing)" stroke-width="3"/>
  <text x="512" y="684" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="${Math.min(46, titleSize)}" fill="#f8fafc" letter-spacing="4">${safeTitle}</text>
  <text x="512" y="770" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="22" fill="${accent}" letter-spacing="5">${safeSub}</text>
</svg>`;
  }

  if (params.kind === 'logo') {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="logoBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#050811"/>
      <stop offset="50%" stop-color="#0d1526"/>
      <stop offset="100%" stop-color="#04070d"/>
    </linearGradient>
    <linearGradient id="shieldGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="${primary}"/>
      <stop offset="100%" stop-color="${accent}"/>
    </linearGradient>
  </defs>
  <rect width="1024" height="1024" fill="url(#logoBg)"/>
  <circle cx="512" cy="430" r="320" fill="${primary}" fill-opacity="0.1"/>
  <polygon points="512,130 770,278 770,574 512,722 254,574 254,278" fill="#0b1322" stroke="url(#shieldGrad)" stroke-width="14"/>
  <polygon points="512,175 730,300 730,552 512,677 294,552 294,300" fill="none" stroke="${accent}" stroke-opacity="0.45" stroke-width="3"/>
  <path d="M402 495 L512 290 L622 495 Z" fill="none" stroke="url(#shieldGrad)" stroke-width="14" stroke-linejoin="round"/>
  <text x="512" y="476" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="136" fill="#ffffff" letter-spacing="6">${initials}</text>
  <text x="512" y="815" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="${titleSize}" fill="#ffffff" letter-spacing="5">${safeTitle}</text>
  <rect x="282" y="844" width="460" height="4" rx="2" fill="url(#shieldGrad)"/>
  <text x="512" y="896" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="24" fill="${accent}" letter-spacing="6">${safeSub}</text>
</svg>`;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs>
    <linearGradient id="artBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#060d18"/>
      <stop offset="50%" stop-color="${primary}" stop-opacity="0.45"/>
      <stop offset="100%" stop-color="#050811"/>
    </linearGradient>
    <linearGradient id="artAccent" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${primary}"/>
      <stop offset="100%" stop-color="${accent}"/>
    </linearGradient>
  </defs>
  <rect width="1024" height="1024" fill="url(#artBg)"/>
  <circle cx="512" cy="400" r="240" fill="${accent}" fill-opacity="0.18"/>
  <circle cx="512" cy="400" r="175" fill="#091220" stroke="url(#artAccent)" stroke-width="10"/>
  <path d="M120 710 Q320 560 512 660 T904 620 L1024 1024 L0 1024 Z" fill="#091322" opacity="0.92"/>
  <path d="M0 780 Q290 660 560 760 T1024 720 L1024 1024 L0 1024 Z" fill="#050912"/>
  <rect x="96" y="760" width="832" height="170" rx="24" fill="#091220" fill-opacity="0.92" stroke="url(#artAccent)" stroke-width="4"/>
  <text x="512" y="836" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="${titleSize}" fill="#ffffff" letter-spacing="4">${safeTitle}</text>
  <text x="512" y="892" text-anchor="middle" font-family="Noto Sans" font-weight="700" font-size="26" fill="${accent}" letter-spacing="5">${safeSub}</text>
</svg>`;
}

function renderSvgToPngBuffer(svgMarkup: string): Buffer {
  const fontFiles = resolveBundledWelcomeFonts();
  const resvg = new Resvg(svgMarkup, {
    fitTo: { mode: 'width', value: 1024 },
    font: {
      fontFiles,
      loadSystemFonts: fontFiles.length === 0,
      defaultFontFamily: 'Noto Sans',
    },
  });
  const rendered = resvg.render();
  return Buffer.from(rendered.asPng());
}

export async function generateCustomVisualPng(params: {
  kind: VisualAssetKind;
  userPrompt: string;
  visualPrompt: string;
  titleText: string;
  subtitleText: string;
  primaryColor: string;
  accentColor: string;
}): Promise<Buffer> {
  const safeTitle =
    params.titleText.replace(/[^\x20-\x7E]/g, '').trim().slice(0, 22) || 'FADI KING';
  const safeSub =
    params.subtitleText.replace(/[^\x20-\x7E]/g, '').trim().slice(0, 30) || 'OFFICIAL DESIGN';

  const designSpec =
    params.kind === 'dp'
      ? 'Design a high-end 1024x1024 square profile picture (DP) with a bold circular focal frame, rich gradients, subtle glowing aura rings, decorative crest/portrait/emblem vector elements matching the prompt, and clean centered typography.'
      : params.kind === 'logo'
        ? 'Design a luxury modern 1024x1024 brand logo with a bold custom vector emblem/monogram, sharp geometric symmetry, rich gradient shading, dark or complementary studio backdrop, and crisp typography.'
        : 'Design a vibrant, richly detailed 1024x1024 vector digital artwork / poster scene matching the user request, featuring layered depth, lighting gradients, clean visual storytelling, and balanced framing.';

  try {
    const ai = getClient();
    const promptText = [
      `Create a complete, valid, self-contained 1024x1024 SVG graphic.`,
      `Type: ${params.kind.toUpperCase()}`,
      `User Request: ${params.visualPrompt || params.userPrompt}`,
      `Primary Color: ${params.primaryColor}, Accent Color: ${params.accentColor}`,
      `Display Title (ASCII only): "${safeTitle}"`,
      `Subtitle (ASCII only): "${safeSub}"`,
      designSpec,
      `STRICT SVG RULES:`,
      `1. Output ONLY raw <svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">...</svg> markup with zero markdown fences or explanations.`,
      `2. Use font-family="Noto Sans" on all <text> elements and keep text purely English/ASCII letters and numbers so fonts render crisply without tofu boxes.`,
      `3. Never use external image URLs, <foreignObject>, CSS animations, or <script>. Use rich SVG <defs>, <linearGradient>, <radialGradient>, <path>, <polygon>, <circle>, <rect>, and geometric details.`,
      `4. Escape any & as &amp; inside SVG text.`,
    ].join('\n');

    let response;
    try {
      response = await ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: [{ role: 'user', parts: [{ text: promptText }] }],
      });
    } catch {
      response = await ai.models.generateContent({
        model: 'gemini-3.5-flash-lite',
        contents: [{ role: 'user', parts: [{ text: promptText }] }],
      });
    }

    const sanitizedSvg = sanitizeGeneratedSvg(response.text || '');
    if (sanitizedSvg) {
      const pngBuffer = renderSvgToPngBuffer(sanitizedSvg);
      if (pngBuffer.length > 512) {
        return pngBuffer;
      }
    }
  } catch (err) {
    logger.warn('assistant', `LLM SVG generation fallback used: ${(err as Error).message}`);
  }

  const fallbackSvg = buildFallbackSvg({
    kind: params.kind,
    titleText: safeTitle,
    subtitleText: safeSub,
    primaryColor: params.primaryColor,
    accentColor: params.accentColor,
  });
  return renderSvgToPngBuffer(fallbackSvg);
}

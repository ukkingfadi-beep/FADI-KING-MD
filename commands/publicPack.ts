import type { WAMessage } from '@whiskeysockets/baileys';
import { loadConfig } from '../config/bot.config.ts';
import {
  extractBodyText,
  extractRawTargetCandidates,
  getBotJids,
  getCachedGroupMetadata,
  hasValidMediaPayload,
  jidUserPart,
  lookupKnownUserName,
  normalizeBareJid,
  participantMatchesAny,
  unwrapMessage,
} from '../utils/jidHelper.ts';
import {
  applyBlurToImageBuffer,
  convertMediaToWebpSticker,
  convertStickerToPng,
  detectMediaType,
  downloadMessageMedia,
  extractQuotedMessage,
  injectWebpStickerExif,
  removeBackgroundFromImage,
  renderEmojiMixFallbackPng,
  renderTtpSticker,
  synthesizeTts2VoiceNote,
  upscaleImageHd,
} from '../utils/mediaHelper.ts';
import { downloadYouTubePlayAudio } from '../utils/socialDownloader.ts';
import type { BotCommand, CommandContext } from './types.ts';

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const SURAH_ALIAS_MAP: Record<string, string> = {
  fatiha: '1:1',
  alfatiha: '1:1',
  baqarah: '2:255',
  kursi: '2:255',
  ayatkursi: '2:255',
  ayatul: '2:255',
  imran: '3:1',
  nisa: '4:1',
  maidah: '5:1',
  kahf: '18:1',
  maryam: '19:1',
  taha: '20:1',
  nur: '24:35',
  yasin: '36:1',
  yaseen: '36:1',
  rahman: '55:1',
  arrahman: '55:1',
  waqiah: '56:1',
  mulk: '67:1',
  muzammil: '73:1',
  duha: '93:1',
  inshirah: '94:1',
  qadr: '97:1',
  asr: '103:1',
  kauthar: '108:1',
  kafirun: '109:1',
  nasr: '110:1',
  ikhlas: '112:1',
  falaq: '113:1',
  nas: '114:1',
};

const POPULAR_AYAH_REFS = [
  '1:1',
  '2:152',
  '2:186',
  '2:255',
  '2:286',
  '3:139',
  '3:173',
  '13:28',
  '14:7',
  '20:114',
  '21:87',
  '39:53',
  '55:13',
  '65:3',
  '93:5',
  '94:5',
  '112:1',
];

interface DuaEntry {
  keys: string[];
  title: string;
  arabic: string;
  translit: string;
  urdu: string;
  english: string;
  ref: string;
}

const MASNOON_DUAS: DuaEntry[] = [
  {
    keys: ['subah', 'morning', 'fajr', 'day'],
    title: 'Subah Ki Dua (Morning Protection)',
    arabic: 'أَصْبَحْنَا وَأَصْبَحَ الْمُلْكُ لِلَّهِ، وَالْحَمْدُ لِلَّهِ، لَا إِلَٰهَ إِلَّا اللَّهُ وَحْدَهُ لَا شَرِيكَ لَهُ',
    translit: 'Asbahna wa asbahal-mulku lillah, walhamdulillahi la ilaha illallahu wahdahu la sharika lah.',
    urdu: 'Hum ne subah ki aur Allah ki badshahi ne subah ki, aur tamam tareefein Allah ke liye hain.',
    english: 'We have reached the morning and at this very time all sovereignty belongs to Allah, and all praise is for Allah.',
    ref: 'Sahih Muslim 2723',
  },
  {
    keys: ['sham', 'evening', 'maghrib', 'night'],
    title: 'Shaam Ki Dua (Evening Protection)',
    arabic: 'أَمْسَيْنَا وَأَمْسَى الْمُلْكُ لِلَّهِ، وَالْحَمْدُ لِلَّهِ، أَعُوذُ بِكَلِمَاتِ اللَّهِ التَّامَّاتِ مِنْ شَرِّ مَا خَلَقَ',
    translit: 'Amsayna wa amsal-mulku lillah, walhamdulillah. A‘udhu bikalimatillahit-tammati min sharri ma khalaq.',
    urdu: 'Hum ne shaam ki aur tamam badshahi Allah ki hai; main Allah ke kamil kalimaat ki panah mangta hoon.',
    english: 'We have reached the evening and sovereignty belongs to Allah. I seek refuge in Allah’s perfect words from the evil of creation.',
    ref: 'Sahih Muslim 2708',
  },
  {
    keys: ['safar', 'travel', 'journey', 'drive', 'ride'],
    title: 'Safar Ki Dua (Travel)',
    arabic: 'سُبْحَانَ الَّذِي سَخَّرَ لَنَا هَٰذَا وَمَا كُنَّا لَهُ مُقْرِنِينَ وَإِنَّا إِلَىٰ رَبِّنَا لَمُنقَلِبُونَ',
    translit: 'Subhanalladhi sakh-khara lana hadha wa ma kunna lahu muqrinin, wa inna ila Rabbina lamunqalibun.',
    urdu: 'Pak hai woh Zaat jis ne is sawari ko hamare qabu mein kiya, aur beshak humein apne Rab ki taraf lautna hai.',
    english: 'Glory to Him who has subjected this to us, and we could never have done it ourselves; to our Lord we shall surely return.',
    ref: 'Surah Az-Zukhruf 43:13-14 / Muslim',
  },
  {
    keys: ['khana', 'food', 'eat', 'meal', 'bismillah'],
    title: 'Khana Khane Ki Dua (Before Meal)',
    arabic: 'بِسْمِ اللَّهِ وَعَلَى بَرَكَةِ اللَّهِ',
    translit: 'Bismillahi wa ‘ala barakatillah.',
    urdu: 'Allah ke naam se aur Allah ki barkat ke sath shuru karta hoon.',
    english: 'In the name of Allah and with the blessings of Allah.',
    ref: 'Al-Mustadrak / Abu Dawud 3767',
  },
  {
    keys: ['sone', 'sleep', 'neend', 'bed'],
    title: 'Sone Ki Dua (Before Sleep)',
    arabic: 'اللَّهُمَّ بِاسْمِكَ أَمُوتُ وَأَحْيَا',
    translit: 'Allahumma bismika amutu wa ahya.',
    urdu: 'Aye Allah! Tere hi naam ke sath marta hoon (sota hoon) aur zinda hota hoon (jaagta hoon).',
    english: 'O Allah, in Your name I die (sleep) and I live (wake).',
    ref: 'Sahih al-Bukhari 6324',
  },
  {
    keys: ['shifa', 'sick', 'bemar', 'health', 'pain', 'ill'],
    title: 'Shifa Ki Dua (For Healing)',
    arabic: 'اللَّهُمَّ رَبَّ النَّاسِ أَذْهِبِ الْبَأْسَ، اشْفِ أَنْتَ الشَّافِي، لَا شِفَاءَ إِلَّا شِفَاؤُكَ',
    translit: 'Allahumma Rabban-nasi adhhibil-ba’sa, ishfi Antash-Shafi, la shifa’a illa shifa’uk.',
    urdu: 'Aye logon ke Rab! Takleef door farma de aur shifa ata farma, Tu hi Shifa dene wala hai.',
    english: 'O Allah, Lord of mankind, remove the affliction and heal; You are the Healer, there is no healing except Yours.',
    ref: 'Sahih al-Bukhari 5743',
  },
  {
    keys: ['exam', 'ilm', 'study', 'knowledge', 'parhai'],
    title: 'Ilm Aur Exam Mein Kamyabi Ki Dua',
    arabic: 'رَبِّ زِدْنِي عِلْمًا وَرَبِّ اشْرَحْ لِي صَدْرِي وَيَسِّرْ لِي أَمْرِي',
    translit: 'Rabbi zidni ‘ilma, wa Rabbish-rahli sadri wa yassir li amri.',
    urdu: 'Aye mere Rab! Mere ilm mein izafa farma, mera seena khol de aur mera kaam asaan farma.',
    english: 'My Lord, increase me in knowledge, expand my chest, and make my task easy for me.',
    ref: 'Quran 20:114 & 20:25-26',
  },
  {
    keys: ['parents', 'waldain', 'maa', 'baap', 'mother', 'father'],
    title: 'Waldain (Parents) Ke Liye Dua',
    arabic: 'رَبِّ ارْحَمْهُمَا كَمَا رَبَّيَانِي صَغِيرًا',
    translit: 'Rabbir-hamhuma kama rabbayani saghira.',
    urdu: 'Aye mere Rab! Un dono (maa baap) par reham farma jaisa unhon ne bachpan mein meri parwarish ki.',
    english: 'My Lord, have mercy upon them as they brought me up when I was small.',
    ref: 'Surah Al-Isra 17:24',
  },
  {
    keys: ['hajat', 'rizq', 'help', 'mushkil', 'stress', 'relief'],
    title: 'Mushkil Aur Pareshani Door Karne Ki Dua',
    arabic: 'لَا إِلَٰهَ إِلَّا أَنْتَ سُبْحَانَكَ إِنِّي كُنْتُ مِنَ الظَّالِمِينَ',
    translit: 'La ilaha illa Anta Subhanaka inni kuntu minaz-zalimin.',
    urdu: 'Tere siwa koi mabood nahi, Tu pak hai, beshak main hi ghalti karne walon mein se tha.',
    english: 'There is no deity except You; exalted are You. Indeed, I have been of the wrongdoers.',
    ref: 'Surah Al-Anbiya 21:87',
  },
  {
    keys: ['barish', 'rain', 'weather'],
    title: 'Barish Ki Dua (During Rain)',
    arabic: 'اللَّهُمَّ صَيِّبًا نَافِعًا',
    translit: 'Allahumma sayyiban nafi‘a.',
    urdu: 'Aye Allah! Is barish ko nafa dene wali (faydemand) barish bana de.',
    english: 'O Allah, make it a beneficial downpour.',
    ref: 'Sahih al-Bukhari 1032',
  },
  {
    keys: ['protection', 'hifazat', 'evil', 'nazar'],
    title: 'Hifazat Aur Nazar-e-Bad Se Bachao Ki Dua',
    arabic: 'بِسْمِ اللَّهِ الَّذِي لَا يَضُرُّ مَعَ اسْمِهِ شَيْءٌ فِي الْأَرْضِ وَلَا فِي السَّمَاءِ وَهُوَ السَّمِيعُ الْعَلِيمُ',
    translit: 'Bismillahilladhi la yadurru ma‘as-mihi shay’un fil-ardi wa la fis-sama’i wa Huwas-Sami‘ul-‘Alim.',
    urdu: 'Us Allah ke naam se jis ke naam ke sath zameen o aasman ki koi cheez nuqsan nahi pohanchati.',
    english: 'In the name of Allah, with whose name nothing in the earth or heaven can harm; He is the All-Hearing, All-Knowing.',
    ref: 'Sunan Abi Dawud 5088',
  },
  {
    keys: ['istighfar', 'tauba', 'forgiveness', 'gunah'],
    title: 'Astaghfirullah (Sayyid-ul-Istighfar Short)',
    arabic: 'أَسْتَغْفِرُ اللَّهَ الْعَظِيمَ الَّذِي لَا إِلَٰهَ إِلَّا هُوَ الْحَيُّ الْقَيُّومُ وَأَتُوبُ إِلَيْهِ',
    translit: 'Astaghfirullahal-‘Azim alladhi la ilaha illa Huwal-Hayyul-Qayyumu wa atubu ilayh.',
    urdu: 'Main Allah Azim se bakhshish mangta hoon jo Hamesha Zinda aur Qaim hai, aur Usi ke huzoor tauba karta hoon.',
    english: 'I seek forgiveness from Allah the Almighty, besides whom there is no deity, the Ever-Living, Sustainer, and I repent to Him.',
    ref: 'At-Tirmidhi 3577',
  },
];

const DARES_LIST: string[] = [
  'Send a 10-second voice note singing your favorite song loudly in this chat right now!',
  'Change your WhatsApp About/Bio to "Powered by FADI KING MD 👑" for the next 2 hours.',
  'Type the last 3 messages you sent in your recent chat without any explanation.',
  'Send the 5th photo in your gallery (crop out anything private if needed) or describe it honestly!',
  'Confess the funniest excuse you ever gave when you were late.',
  'Text your best friend "I need 5000 rupees urgently for biryani" and screenshot/share their reply!',
  'Talk only in emojis for your next 4 messages in this group.',
  'Give a 1-sentence overly dramatic Bollywood-style compliment to the person above your message.',
  'Reveal how much screen time your phone had yesterday without lying!',
  'Send a voice note saying "Main is group ka sabse shareef insaan hoon" in a serious news anchor voice.',
  'Drop your top 3 most used emojis right now.',
  'Admit one guilty-pleasure snack you eat at 2 AM.',
  'Type a full sentence using only your eyes closed — no autocorrect!',
  'Tag someone in this group who takes 3 hours to reply to simple texts.',
  'Tell everyone the most embarrassing autocorrect fail you ever sent.',
  'Say "Assalamualaikum" in 3 different languages in a voice note!',
  'Show your current phone battery percentage — if it is under 25%, charge it right now.',
  'Send a selfie/sticker showing your current mood.',
];

function formatCompactCount(num: unknown): string {
  const n = Number(num);
  if (!Number.isFinite(n) || n < 0) return 'N/A';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function formatBytesHuman(bytes: unknown): string {
  const b = Number(bytes);
  if (!Number.isFinite(b) || b <= 0) return 'Unknown';
  if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${b} B`;
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractImageOrStickerPayload(ctx: CommandContext): {
  mediaContent: NonNullable<WAMessage['message']>;
  mediaType: 'image' | 'sticker';
} | null {
  if (!ctx.msg) return null;
  const quoted = extractQuotedMessage(ctx.msg);
  const direct = unwrapMessage(ctx.msg.message) || ctx.msg.message;

  for (const candidate of [quoted, direct]) {
    if (!candidate) continue;
    const mType = detectMediaType(candidate);
    if ((mType === 'image' || mType === 'sticker') && hasValidMediaPayload(candidate)) {
      return { mediaContent: candidate, mediaType: mType };
    }
  }
  return null;
}

function splitGraphemeEmojis(raw: string): string[] {
  const segmenter =
    typeof Intl !== 'undefined' && 'Segmenter' in Intl
      ? new (Intl as unknown as {
          Segmenter: new (locale: string, opts: { granularity: string }) => {
            segment: (input: string) => Iterable<{ segment: string }>;
          };
        }).Segmenter('en', { granularity: 'grapheme' })
      : null;

  const segments = segmenter
    ? Array.from(segmenter.segment(raw)).map((s) => s.segment)
    : Array.from(raw);

  return segments
    .map((s) => s.trim())
    .filter((s) => s && !/^[+\s,|/&_-]+$/.test(s))
    .filter((s) => /[\p{Emoji_Presentation}\p{Extended_Pictographic}]/u.test(s));
}

function emojiToKitchenCodes(emoji: string): string[] {
  const full = Array.from(emoji)
    .map((ch) => `u${ch.codePointAt(0)!.toString(16).toLowerCase()}`)
    .join('-');
  const stripped = Array.from(emoji)
    .filter((ch) => ch.codePointAt(0) !== 0xfe0f)
    .map((ch) => `u${ch.codePointAt(0)!.toString(16).toLowerCase()}`)
    .join('-');
  return Array.from(new Set([stripped, full]));
}

async function fetchGoogleEmojiKitchenPng(e1: string, e2: string): Promise<Buffer | null> {
  const codes1 = emojiToKitchenCodes(e1);
  const codes2 = emojiToKitchenCodes(e2);
  const dates = [
    '20201001',
    '20210218',
    '20210521',
    '20210831',
    '20211115',
    '20220203',
    '20220506',
    '20220815',
    '20221101',
    '20230301',
    '20230418',
    '20230803',
    '20231113',
    '20240206',
    '20240530',
  ];

  const urls: string[] = [];
  for (const d of dates) {
    for (const c1 of codes1) {
      for (const c2 of codes2) {
        urls.push(`https://www.gstatic.com/android/keyboard/emojikitchen/${d}/${c1}/${c1}_${c2}.png`);
        if (c1 !== c2) {
          urls.push(`https://www.gstatic.com/android/keyboard/emojikitchen/${d}/${c2}/${c2}_${c1}.png`);
        }
      }
    }
  }

  // Probe in fast parallel batches of 10
  for (let i = 0; i < urls.length; i += 10) {
    const batch = urls.slice(i, i + 10);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3200);
    try {
      const winner = await Promise.any(
        batch.map(async (url) => {
          const res = await fetch(url, { signal: controller.signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const ct = res.headers.get('content-type') || '';
          if (!ct.includes('image/')) throw new Error('Not image');
          const arr = await res.arrayBuffer();
          if (arr.byteLength < 256) throw new Error('Empty image');
          return Buffer.from(arr);
        })
      );
      controller.abort();
      clearTimeout(timer);
      return winner;
    } catch {
      clearTimeout(timer);
    }
  }

  return null;
}

const COUNTRY_DIAL_MAP: Array<{
  code: string;
  country: string;
  iso: string;
  flag: string;
  tz: string;
  carriers?: Array<{ prefix: RegExp; name: string }>;
}> = [
  {
    code: '92',
    country: 'Pakistan',
    iso: 'PK',
    flag: '🇵🇰',
    tz: 'Asia/Karachi (PKT, UTC+5)',
    carriers: [
      { prefix: /^9230[0-9]/, name: 'Jazz (Mobilink)' },
      { prefix: /^9232[0-9]/, name: 'Jazz (Warid)' },
      { prefix: /^9231[0-9]/, name: 'Zong 4G' },
      { prefix: /^9233[0-9]/, name: 'Ufone 4G' },
      { prefix: /^9234[0-9]/, name: 'Telenor Pakistan' },
      { prefix: /^9235[0-9]/, name: 'SCOM' },
      { prefix: /^9237[0-9]/, name: 'ONIC / Digital MVNO' },
    ],
  },
  {
    code: '91',
    country: 'India',
    iso: 'IN',
    flag: '🇮🇳',
    tz: 'Asia/Kolkata (IST, UTC+5:30)',
  },
  {
    code: '971',
    country: 'United Arab Emirates',
    iso: 'AE',
    flag: '🇦🇪',
    tz: 'Asia/Dubai (GST, UTC+4)',
    carriers: [
      { prefix: /^97150|97156|97154/, name: 'Etisalat (e&)' },
      { prefix: /^97152|97155|97158/, name: 'du (EITC)' },
    ],
  },
  {
    code: '966',
    country: 'Saudi Arabia',
    iso: 'SA',
    flag: '🇸🇦',
    tz: 'Asia/Riyadh (AST, UTC+3)',
    carriers: [
      { prefix: /^96650|96653|96655/, name: 'STC' },
      { prefix: /^96654|96656/, name: 'Mobily' },
      { prefix: /^96658|96659/, name: 'Zain KSA' },
    ],
  },
  { code: '44', country: 'United Kingdom', iso: 'GB', flag: '🇬🇧', tz: 'Europe/London (GMT/BST)' },
  { code: '1', country: 'United States / Canada', iso: 'US', flag: '🇺🇸', tz: 'America/New_York..Los_Angeles' },
  { code: '880', country: 'Bangladesh', iso: 'BD', flag: '🇧🇩', tz: 'Asia/Dhaka (BST, UTC+6)' },
  { code: '62', country: 'Indonesia', iso: 'ID', flag: '🇮🇩', tz: 'Asia/Jakarta (WIB, UTC+7)' },
  { code: '60', country: 'Malaysia', iso: 'MY', flag: '🇲🇾', tz: 'Asia/Kuala_Lumpur (MYT, UTC+8)' },
  { code: '90', country: 'Turkey', iso: 'TR', flag: '🇹🇷', tz: 'Europe/Istanbul (TRT, UTC+3)' },
  { code: '20', country: 'Egypt', iso: 'EG', flag: '🇪🇬', tz: 'Africa/Cairo (EET, UTC+2)' },
  { code: '234', country: 'Nigeria', iso: 'NG', flag: '🇳🇬', tz: 'Africa/Lagos (WAT, UTC+1)' },
  { code: '27', country: 'South Africa', iso: 'ZA', flag: '🇿🇦', tz: 'Africa/Johannesburg (SAST, UTC+2)' },
  { code: '49', country: 'Germany', iso: 'DE', flag: '🇩🇪', tz: 'Europe/Berlin (CET, UTC+1)' },
  { code: '33', country: 'France', iso: 'FR', flag: '🇫🇷', tz: 'Europe/Paris (CET, UTC+1)' },
  { code: '974', country: 'Qatar', iso: 'QA', flag: '🇶🇦', tz: 'Asia/Qatar (AST, UTC+3)' },
  { code: '965', country: 'Kuwait', iso: 'KW', flag: '🇰🇼', tz: 'Asia/Kuwait (AST, UTC+3)' },
  { code: '968', country: 'Oman', iso: 'OM', flag: '🇴🇲', tz: 'Asia/Muscat (GST, UTC+4)' },
  { code: '973', country: 'Bahrain', iso: 'BH', flag: '🇧🇭', tz: 'Asia/Bahrain (AST, UTC+3)' },
];

export const publicPackCommands: BotCommand[] = [
  // 1. .quran
  {
    name: 'quran',
    category: 'general',
    description: 'Quran Pak ki kisi bhi Ayat (e.g. 2:255 ya Surah name) ka Arabic, Urdu aur English tarjuma dikhaye',
    usage: 'quran [surah:ayah | keyword]',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const raw = ctx.text.trim();
      let ref = POPULAR_AYAH_REFS[Math.floor(Math.random() * POPULAR_AYAH_REFS.length)];

      if (raw) {
        const lower = raw.toLowerCase().replace(/^surah\s+/i, '').trim();
        if (/^\d{1,3}:\d{1,3}$/.test(lower)) {
          ref = lower;
        } else if (/^\d{1,3}$/.test(lower)) {
          const surahNum = Math.max(1, Math.min(114, Number(lower)));
          ref = `${surahNum}:1`;
        } else if (SURAH_ALIAS_MAP[lower.replace(/[^a-z]/g, '')]) {
          ref = SURAH_ALIAS_MAP[lower.replace(/[^a-z]/g, '')];
        } else {
          // Try live Quran search first
          try {
            const searchRes = await fetch(
              `https://api.alquran.cloud/v1/search/${encodeURIComponent(raw)}/all/en`,
              { signal: AbortSignal.timeout(9000) }
            );
            if (searchRes.ok) {
              const sJson = (await searchRes.json()) as {
                data?: { matches?: Array<{ surah?: { number?: number }; numberInSurah?: number }> };
              };
              const first = sJson.data?.matches?.[0];
              if (first?.surah?.number && first?.numberInSurah) {
                ref = `${first.surah.number}:${first.numberInSurah}`;
              }
            }
          } catch {
            // Fall through to selected reference
          }
        }
      }

      try {
        const res = await fetch(
          `https://api.alquran.cloud/v1/ayah/${encodeURIComponent(ref)}/editions/quran-uthmani,en.sahih,ur.jalandhry`,
          { signal: AbortSignal.timeout(10_000) }
        );
        if (!res.ok) {
          throw new Error(`Quran API returned HTTP ${res.status} for "${ref}"`);
        }
        const json = (await res.json()) as {
          code?: number;
          data?: Array<{
            text?: string;
            numberInSurah?: number;
            surah?: {
              number?: number;
              name?: string;
              englishName?: string;
              englishNameTranslation?: string;
              numberOfAyahs?: number;
            };
          }>;
        };

        const editions = json.data || [];
        if (editions.length === 0) {
          throw new Error(`No Quran verse found for "${raw || ref}". Try e.g. \`.quran 2:255\`.`);
        }
        const ar = editions[0];
        const en = editions[1];
        const ur = editions[2];
        const surah = ar.surah || {};

        const out = [
          `📖 *Al-Quran Al-Kareem*`,
          `🕌 *Surah:* ${surah.englishName || 'Surah'} (${surah.name || ''}) — *${surah.number || '?'}:${ar.numberInSurah || '?'}*`,
          ``,
          `${ar.text || ''}`,
          ``,
          ur?.text ? `🌙 *Urdu:* ${ur.text}` : '',
          en?.text ? `🌍 *English:* ${en.text}` : '',
          ``,
          `_Tip: Use \`${ctx.prefix}quran 2:255\`, \`${ctx.prefix}quran yasin\`, or \`${ctx.prefix}quran patience\`._`,
        ]
          .filter((l, idx, arr) => !(l === '' && arr[idx - 1] === ''))
          .join('\n');

        await ctx.reply(out);
        return out;
      } catch (err) {
        const msg = `❌ Quran lookup failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 2. .namaz
  {
    name: 'namaz',
    category: 'general',
    description: 'Kisi bhi shehar ke aaj ke live Namaz (Salah) timings aur Hijri tarikh dikhaye',
    usage: 'namaz [city, country]',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const raw = ctx.text.trim() || 'Karachi, Pakistan';
      try {
        let url: string;
        if (raw.includes(',')) {
          const [cityPart, ...rest] = raw.split(',');
          const city = cityPart.trim() || 'Karachi';
          const country = rest.join(',').trim() || 'Pakistan';
          url = `https://api.aladhan.com/v1/timingsByCity?city=${encodeURIComponent(city)}&country=${encodeURIComponent(country)}&method=1`;
        } else {
          url = `https://api.aladhan.com/v1/timingsByAddress?address=${encodeURIComponent(raw)}&method=1`;
        }

        const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        if (!res.ok) {
          throw new Error(`Prayer timings API returned HTTP ${res.status}`);
        }
        const json = (await res.json()) as {
          code?: number;
          data?: {
            timings?: Record<string, string>;
            date?: {
              readable?: string;
              hijri?: { date?: string; month?: { en?: string }; year?: string };
            };
            meta?: { timezone?: string; method?: { name?: string } };
          };
        };

        const timings = json.data?.timings;
        if (!timings) {
          throw new Error(`Could not resolve prayer timings for "${raw}".`);
        }

        const hijri = json.data?.date?.hijri;
        const hijriText = hijri?.date
          ? `${hijri.date} (${hijri.month?.en || ''} ${hijri.year || ''} AH)`
          : 'N/A';

        const out = [
          `🕌 *Namaz Timings — ${raw}*`,
          `📅 *Date:* ${json.data?.date?.readable || 'Today'}`,
          `🌙 *Hijri:* ${hijriText}`,
          `🕰️ *Timezone:* ${json.data?.meta?.timezone || 'Local'}`,
          ``,
          `• *Fajr:* ${timings.Fajr || 'N/A'}`,
          `• *Sunrise:* ${timings.Sunrise || 'N/A'}`,
          `• *Dhuhr:* ${timings.Dhuhr || 'N/A'}`,
          `• *Asr:* ${timings.Asr || 'N/A'}`,
          `• *Maghrib:* ${timings.Maghrib || 'N/A'}`,
          `• *Isha:* ${timings.Isha || 'N/A'}`,
          ``,
          `_Method: ${json.data?.meta?.method?.name || 'Karachi'}_`,
        ].join('\n');

        await ctx.reply(out);
        return out;
      } catch (err) {
        const msg = `❌ Namaz timings failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 3. .dua
  {
    name: 'dua',
    category: 'general',
    description: 'Masnoon Duas Arabic, Urdu aur English tarjume ke sath dikhaye',
    usage: 'dua [topic e.g. subah, safar, shifa, exam, parents]',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const q = ctx.text.trim().toLowerCase();
      let selected: DuaEntry | undefined;

      if (q) {
        selected = MASNOON_DUAS.find(
          (d) =>
            d.keys.some((k) => q.includes(k) || k.includes(q)) ||
            d.title.toLowerCase().includes(q)
        );
      }

      if (!selected) {
        selected = MASNOON_DUAS[Math.floor(Math.random() * MASNOON_DUAS.length)];
      }

      const topics = MASNOON_DUAS.map((d) => d.keys[0]).join(', ');
      const out = [
        `🤲 *${selected.title}*`,
        ``,
        `${selected.arabic}`,
        ``,
        `🔤 *Read:* _${selected.translit}_`,
        `🌙 *Urdu:* ${selected.urdu}`,
        `🌍 *English:* ${selected.english}`,
        `📚 *Ref:* ${selected.ref}`,
        ``,
        `_Topics: ${topics}_`,
      ].join('\n');

      await ctx.reply(out);
      return out;
    },
  },

  // 4. .removebg
  {
    name: 'removebg',
    category: 'media',
    description: 'Replied photo ya sticker ka background remove karke transparent PNG banaye',
    usage: 'removebg (reply or attach image/sticker)',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 3,
    execute: async (ctx) => {
      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg = `Reply to a photo or sticker with \`${ctx.prefix}removebg\` on WhatsApp to remove its background into a transparent PNG.`;
        await ctx.reply(msg);
        return msg;
      }

      const target = extractImageOrStickerPayload(ctx);
      if (!target) {
        const msg = `Send or reply to a photo or sticker with \`${ctx.prefix}removebg\`.`;
        await ctx.reply(msg);
        return msg;
      }

      try {
        const rawBuf = await downloadMessageMedia(ctx.sock, {
          key: ctx.msg.key,
          message: target.mediaContent,
        });
        const imgBuf = target.mediaType === 'sticker' ? await convertStickerToPng(rawBuf) : rawBuf;
        const result = await removeBackgroundFromImage(imgBuf);

        await ctx.sock.sendMessage(
          ctx.chatId,
          {
            document: result.buffer,
            mimetype: result.mimetype,
            fileName: `fadi-removebg-${Date.now()}.png`,
            caption: `✂️ *Background Removed* (${result.method})\n_Sent as PNG document to keep full transparency._`,
          },
          { quoted: ctx.msg }
        );
        return `Background removed via ${result.method}.`;
      } catch (err) {
        const msg = `❌ RemoveBG failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 5. .hd
  {
    name: 'hd',
    category: 'media',
    description: 'Kisi bhi photo ko 2x HD resolution aur crisp clarity mein upscale kare',
    usage: 'hd (reply or attach image/sticker)',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 3,
    execute: async (ctx) => {
      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg = `Reply to any photo on WhatsApp with \`${ctx.prefix}hd\` to upscale and sharpen it to HD.`;
        await ctx.reply(msg);
        return msg;
      }

      const target = extractImageOrStickerPayload(ctx);
      if (!target) {
        const msg = `Send or reply to a photo or sticker with \`${ctx.prefix}hd\`.`;
        await ctx.reply(msg);
        return msg;
      }

      try {
        const rawBuf = await downloadMessageMedia(ctx.sock, {
          key: ctx.msg.key,
          message: target.mediaContent,
        });
        const imgBuf = target.mediaType === 'sticker' ? await convertStickerToPng(rawBuf) : rawBuf;
        const hdBuf = await upscaleImageHd(imgBuf);

        await ctx.sock.sendMessage(
          ctx.chatId,
          {
            image: hdBuf,
            caption: `✨ *HD Upscaled & Sharpened* — ${loadConfig().botName}`,
          },
          { quoted: ctx.msg }
        );
        return `Sent HD enhanced image (${(hdBuf.length / 1024).toFixed(0)} KB).`;
      } catch (err) {
        const msg = `❌ HD enhancement failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 6. .ttp
  {
    name: 'ttp',
    category: 'media',
    description: 'Text ko colorful bold typography WhatsApp sticker mein convert kare',
    usage: 'ttp <text> (or reply to text)',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const quoted = ctx.msg ? extractQuotedMessage(ctx.msg) : null;
      const quotedText = quoted ? extractBodyText(quoted).trim() : '';
      const text = (ctx.text || quotedText).trim();

      if (!text) {
        const msg = `Usage: \`${ctx.prefix}ttp FADI KING\` (or reply to any text message).`;
        await ctx.reply(msg);
        return msg;
      }

      const cfg = loadConfig();
      const webpBuffer = await renderTtpSticker(
        text,
        cfg.botName || 'FADI KING MD',
        ctx.pushName || cfg.ownerName || 'FADI KING'
      );

      if (!ctx.sock || ctx.isSimulated) {
        const msg = `🎨 Rendered TTP text sticker for "${text.slice(0, 40)}" (${webpBuffer.length} bytes WebP).`;
        await ctx.reply(msg);
        return msg;
      }

      await ctx.sock.sendMessage(
        ctx.chatId,
        { sticker: webpBuffer },
        { quoted: ctx.msg ?? undefined }
      );
      return `TTP sticker sent for "${text.slice(0, 40)}".`;
    },
  },

  // 7. .take
  {
    name: 'take',
    category: 'media',
    description: 'Kisi bhi WhatsApp sticker ka pack name aur author name apna set kare',
    usage: 'take [pack | author] (reply to sticker)',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 2,
    execute: async (ctx) => {
      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg = `Reply to a sticker on WhatsApp with \`${ctx.prefix}take My Pack | My Name\` to claim its pack metadata.`;
        await ctx.reply(msg);
        return msg;
      }

      const quoted = extractQuotedMessage(ctx.msg);
      if (detectMediaType(quoted) !== 'sticker' || !hasValidMediaPayload(quoted)) {
        const msg = `Reply to a valid sticker using \`${ctx.prefix}take PackName | AuthorName\`.`;
        await ctx.reply(msg);
        return msg;
      }

      const cfg = loadConfig();
      const rawInput = ctx.text.trim();
      let packName = cfg.botName || 'FADI KING MD';
      let packAuthor = ctx.pushName || cfg.ownerName || 'FADI KING';

      if (rawInput.includes('|')) {
        const [p, a] = rawInput.split('|').map((s) => s.trim());
        if (p) packName = p;
        if (a) packAuthor = a;
      } else if (rawInput) {
        packName = rawInput;
      }

      try {
        const stickerBuf = await downloadMessageMedia(ctx.sock, {
          key: ctx.msg.key,
          message: quoted,
        });
        const rebranded = injectWebpStickerExif(stickerBuf, packName, packAuthor, ['👑']);

        await ctx.sock.sendMessage(
          ctx.chatId,
          { sticker: rebranded },
          { quoted: ctx.msg }
        );
        return `Sticker rebranded to "${packName}" by "${packAuthor}".`;
      } catch (err) {
        const msg = `❌ Sticker take failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 8. .blur
  {
    name: 'blur',
    category: 'media',
    description: 'Replied photo ya sticker par smooth Gaussian blur effect lagaye',
    usage: 'blur [1-25] (reply or attach image/sticker)',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const strengthArg = Number(ctx.args[0]);
      const sigma = Number.isFinite(strengthArg) && strengthArg >= 1 && strengthArg <= 25 ? strengthArg : 10;

      if (!ctx.sock || !ctx.msg || ctx.isSimulated) {
        const msg = `Reply to a photo or sticker with \`${ctx.prefix}blur ${sigma}\` on WhatsApp to apply Gaussian blur.`;
        await ctx.reply(msg);
        return msg;
      }

      const target = extractImageOrStickerPayload(ctx);
      if (!target) {
        const msg = `Send or reply to a photo or sticker with \`${ctx.prefix}blur [1-25]\`.`;
        await ctx.reply(msg);
        return msg;
      }

      try {
        const rawBuf = await downloadMessageMedia(ctx.sock, {
          key: ctx.msg.key,
          message: target.mediaContent,
        });
        const imgBuf = target.mediaType === 'sticker' ? await convertStickerToPng(rawBuf) : rawBuf;
        const blurredBuf = await applyBlurToImageBuffer(imgBuf, sigma);

        await ctx.sock.sendMessage(
          ctx.chatId,
          {
            image: blurredBuf,
            caption: `🌫️ *Blurred Image* (Strength: ${sigma})`,
          },
          { quoted: ctx.msg }
        );
        return `Blurred image sent (sigma=${sigma}).`;
      } catch (err) {
        const msg = `❌ Blur failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 9. .apk
  {
    name: 'apk',
    category: 'media',
    description: 'Android APK search kare, version/size details aur direct APK download de',
    usage: 'apk <app name>',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 4,
    execute: async (ctx) => {
      const query = ctx.text.trim();
      if (!query) {
        const msg = `Provide an app name. Example: \`${ctx.prefix}apk CapCut\` or \`${ctx.prefix}apk WhatsApp Lite\`.`;
        await ctx.reply(msg);
        return msg;
      }

      try {
        const res = await fetch(
          `https://ws75.aptoide.com/api/7/apps/search?query=${encodeURIComponent(query)}&limit=5`,
          {
            headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' },
            signal: AbortSignal.timeout(12_000),
          }
        );
        if (!res.ok) {
          throw new Error(`APK store API returned HTTP ${res.status}`);
        }
        const json = (await res.json()) as {
          datalist?: {
            list?: Array<{
              name?: string;
              package?: string;
              icon?: string;
              file?: { vername?: string; filesize?: number; path?: string };
              stats?: { downloads?: number; rating?: { avg?: number } };
            }>;
          };
        };

        const list = json.datalist?.list || [];
        if (list.length === 0) {
          const msg = `No APK results found for "${query}".`;
          await ctx.reply(msg);
          return msg;
        }

        const top = list[0];
        const sizeBytes = Number(top.file?.filesize || 0);
        const apkUrl = top.file?.path || '';
        const lines = [
          `📦 *APK Finder — ${top.name || query}*`,
          `• *Package:* \`${top.package || 'unknown'}\``,
          `• *Version:* ${top.file?.vername || 'Latest'}`,
          `• *Size:* ${formatBytesHuman(sizeBytes)}`,
          `• *Downloads:* ${formatCompactCount(top.stats?.downloads)} | ⭐ ${Number(top.stats?.rating?.avg || 0).toFixed(1)}`,
          apkUrl ? `• *Direct APK:* ${apkUrl}` : '',
        ].filter(Boolean);

        if (list.length > 1) {
          lines.push('', `*Other Matches:*`);
          for (const item of list.slice(1, 4)) {
            lines.push(
              `▸ *${item.name}* (v${item.file?.vername || '?'}, ${formatBytesHuman(item.file?.filesize)})`
            );
          }
        }

        const textCard = lines.join('\n');
        await ctx.reply(textCard);

        // Automatically attach APK document on WhatsApp if <= 22 MB
        if (ctx.sock && !ctx.isSimulated && apkUrl && sizeBytes > 0 && sizeBytes <= 22 * 1024 * 1024) {
          try {
            const apkRes = await fetch(apkUrl, {
              headers: { 'User-Agent': BROWSER_UA },
              signal: AbortSignal.timeout(35_000),
            });
            if (apkRes.ok) {
              const arr = await apkRes.arrayBuffer();
              if (arr.byteLength > 1024 && arr.byteLength <= 24 * 1024 * 1024) {
                const safeName = `${(top.name || query).replace(/[^\w.-]+/g, '_')}.apk`;
                await ctx.sock.sendMessage(
                  ctx.chatId,
                  {
                    document: Buffer.from(arr),
                    mimetype: 'application/vnd.android.package-archive',
                    fileName: safeName,
                  },
                  { quoted: ctx.msg ?? undefined }
                );
              }
            }
          } catch {
            // Link already delivered in textCard
          }
        }

        return textCard;
      } catch (err) {
        const msg = `❌ APK search failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 10. .google
  {
    name: 'google',
    category: 'general',
    description: 'Web search kare aur top links with snippets dikhaye',
    usage: 'google <search query>',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 3,
    execute: async (ctx) => {
      const query = ctx.text.trim();
      if (!query) {
        const msg = `Usage: \`${ctx.prefix}google latest Node.js release\``;
        await ctx.reply(msg);
        return msg;
      }

      try {
        const results: Array<{ title: string; url: string; snippet: string }> = [];

        const htmlRes = await fetch(
          `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
          {
            headers: {
              'User-Agent': BROWSER_UA,
              Accept: 'text/html',
              'Accept-Language': 'en-US,en;q=0.9',
            },
            signal: AbortSignal.timeout(10_000),
          }
        );

        if (htmlRes.ok) {
          const html = await htmlRes.text();
          const blocks = html.split(/class="result\s+results_links/i).slice(1);
          for (const block of blocks) {
            if (results.length >= 5) break;
            const linkMatch = block.match(/<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
            if (!linkMatch) continue;
            let rawUrl = decodeHtmlEntities(linkMatch[1]);
            const uddgMatch = rawUrl.match(/[?&]uddg=([^&]+)/);
            if (uddgMatch?.[1]) {
              rawUrl = decodeURIComponent(uddgMatch[1]);
            } else if (rawUrl.startsWith('//')) {
              rawUrl = `https:${rawUrl}`;
            }
            const title = decodeHtmlEntities(linkMatch[2]);
            const snipMatch = block.match(/class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>/i);
            const snippet = snipMatch ? decodeHtmlEntities(snipMatch[1]) : '';
            if (title && /^https?:\/\//i.test(rawUrl)) {
              results.push({ title, url: rawUrl, snippet });
            }
          }
        }

        // Instant answer fallback if HTML search yields nothing
        if (results.length === 0) {
          const iaRes = await fetch(
            `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`,
            { signal: AbortSignal.timeout(8000) }
          );
          if (iaRes.ok) {
            const ia = (await iaRes.json()) as {
              Heading?: string;
              AbstractText?: string;
              AbstractURL?: string;
              RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
            };
            if (ia.AbstractText && ia.AbstractURL) {
              results.push({
                title: ia.Heading || query,
                url: ia.AbstractURL,
                snippet: ia.AbstractText,
              });
            }
            for (const rt of ia.RelatedTopics || []) {
              if (results.length >= 5) break;
              if (rt.Text && rt.FirstURL) {
                results.push({
                  title: rt.Text.slice(0, 70),
                  url: rt.FirstURL,
                  snippet: rt.Text,
                });
              }
            }
          }
        }

        if (results.length === 0) {
          const msg = `No web results found for "${query}".`;
          await ctx.reply(msg);
          return msg;
        }

        const out = [
          `🔎 *Web Search Results — "${query}"*`,
          '',
          ...results.flatMap((r, i) => [
            `*${i + 1}. ${r.title}*`,
            r.snippet ? `   ${r.snippet.slice(0, 160)}` : '',
            `   🔗 ${r.url}`,
          ]).filter(Boolean),
        ].join('\n');

        await ctx.reply(out);
        return out;
      } catch (err) {
        const msg = `❌ Search failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 11. .img
  {
    name: 'img',
    category: 'media',
    description: 'Kisi bhi topic ki real HD images search karke bheje',
    usage: 'img <search query>',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 4,
    execute: async (ctx) => {
      const query = ctx.text.trim();
      if (!query) {
        const msg = `Usage: \`${ctx.prefix}img mountains sunset\``;
        await ctx.reply(msg);
        return msg;
      }

      const imageUrls: string[] = [];

      // Source 1: Bing Images HTML murl extraction
      try {
        const bingRes = await fetch(
          `https://www.bing.com/images/search?q=${encodeURIComponent(query)}&first=1&safeSearch=Moderate`,
          {
            headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
            signal: AbortSignal.timeout(10_000),
          }
        );
        if (bingRes.ok) {
          const html = await bingRes.text();
          for (const m of html.matchAll(/(?:murl|&quot;murl&quot;:&quot;)(?:&quot;)?(https?:\/\/[^"&\\]+\.(?:jpg|jpeg|png|webp)(?:\?[^"&\\]*)?)/gi)) {
            const clean = decodeHtmlEntities(m[1]).replace(/\\u002f/gi, '/');
            if (!imageUrls.includes(clean)) imageUrls.push(clean);
            if (imageUrls.length >= 12) break;
          }
        }
      } catch {
        // Fall through to Wikimedia Commons
      }

      // Source 2: Wikimedia Commons API fallback
      if (imageUrls.length < 4) {
        try {
          const wmRes = await fetch(
            `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=${encodeURIComponent(
              query
            )}&gsrlimit=8&prop=imageinfo&iiprop=url|mime|size&format=json`,
            {
              headers: { 'User-Agent': 'FadiKingMD/2.5 (WhatsApp Bot)' },
              signal: AbortSignal.timeout(9000),
            }
          );
          if (wmRes.ok) {
            const wm = (await wmRes.json()) as {
              query?: {
                pages?: Record<
                  string,
                  { imageinfo?: Array<{ url?: string; mime?: string; size?: number }> }
                >;
              };
            };
            for (const page of Object.values(wm.query?.pages || {})) {
              const info = page.imageinfo?.[0];
              if (
                info?.url &&
                (info.mime === 'image/jpeg' || info.mime === 'image/png') &&
                (info.size || 0) < 8 * 1024 * 1024 &&
                !imageUrls.includes(info.url)
              ) {
                imageUrls.push(info.url);
              }
            }
          }
        } catch {
          // Ignore fallback errors
        }
      }

      if (imageUrls.length === 0) {
        const msg = `No images found for "${query}".`;
        await ctx.reply(msg);
        return msg;
      }

      if (!ctx.sock || ctx.isSimulated) {
        const preview = [
          `🖼️ *Image Search — "${query}"*`,
          ...imageUrls.slice(0, 3).map((u, i) => `${i + 1}. ${u}`),
        ].join('\n');
        await ctx.reply(preview);
        return preview;
      }

      let sentCount = 0;
      for (const imgUrl of imageUrls.slice(0, 10)) {
        if (sentCount >= 3) break;
        try {
          const r = await fetch(imgUrl, {
            headers: { 'User-Agent': BROWSER_UA },
            signal: AbortSignal.timeout(9000),
          });
          if (!r.ok) continue;
          const ct = r.headers.get('content-type') || '';
          if (!ct.startsWith('image/')) continue;
          const arr = await r.arrayBuffer();
          if (arr.byteLength < 3072 || arr.byteLength > 10 * 1024 * 1024) continue;

          await ctx.sock.sendMessage(
            ctx.chatId,
            {
              image: Buffer.from(arr),
              ...(sentCount === 0 ? { caption: `🖼️ *Results for:* ${query}` } : {}),
            },
            { quoted: ctx.msg ?? undefined }
          );
          sentCount += 1;
        } catch {
          // Try next image URL
        }
      }

      if (sentCount === 0) {
        const msg = `Could not download valid images for "${query}". Try another keyword.`;
        await ctx.reply(msg);
        return msg;
      }

      return `Sent ${sentCount} image(s) for "${query}".`;
    },
  },

  // 12. .wiki
  {
    name: 'wiki',
    category: 'general',
    description: 'Wikipedia se kisi bhi topic ka summary aur photo nikale',
    usage: 'wiki <topic>',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const topic = ctx.text.trim();
      if (!topic) {
        const msg = `Usage: \`${ctx.prefix}wiki Allama Iqbal\` or \`${ctx.prefix}wiki Quantum computing\`.`;
        await ctx.reply(msg);
        return msg;
      }

      const wikiHeaders = { 'User-Agent': 'FadiKingMD/2.5 (https://github.com/fadiking)' };
      try {
        let titleSlug = topic.replace(/\s+/g, '_');
        let res = await fetch(
          `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(titleSlug)}`,
          { headers: wikiHeaders, signal: AbortSignal.timeout(9000) }
        );

        if (!res.ok) {
          const searchRes = await fetch(
            `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(topic)}&limit=1&namespace=0&format=json`,
            { headers: wikiHeaders, signal: AbortSignal.timeout(8000) }
          );
          if (searchRes.ok) {
            const arr = (await searchRes.json()) as [string, string[]];
            const bestTitle = arr?.[1]?.[0];
            if (bestTitle) {
              titleSlug = bestTitle.replace(/\s+/g, '_');
              res = await fetch(
                `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(titleSlug)}`,
                { headers: wikiHeaders, signal: AbortSignal.timeout(9000) }
              );
            }
          }
        }

        if (!res.ok) {
          const msg = `No Wikipedia article found for "${topic}".`;
          await ctx.reply(msg);
          return msg;
        }

        const data = (await res.json()) as {
          title?: string;
          description?: string;
          extract?: string;
          thumbnail?: { source?: string };
          content_urls?: { desktop?: { page?: string } };
        };

        const out = [
          `📚 *Wikipedia: ${data.title || topic}*`,
          data.description ? `_${data.description}_` : '',
          '',
          (data.extract || 'No summary available.').slice(0, 1200),
          '',
          data.content_urls?.desktop?.page ? `🔗 ${data.content_urls.desktop.page}` : '',
        ]
          .filter((l, idx, arr) => !(l === '' && arr[idx - 1] === ''))
          .join('\n');

        if (ctx.sock && !ctx.isSimulated && data.thumbnail?.source) {
          try {
            const imgRes = await fetch(data.thumbnail.source, {
              headers: wikiHeaders,
              signal: AbortSignal.timeout(7000),
            });
            if (imgRes.ok) {
              const buf = Buffer.from(await imgRes.arrayBuffer());
              if (buf.length > 512) {
                await ctx.sock.sendMessage(
                  ctx.chatId,
                  { image: buf, caption: out },
                  { quoted: ctx.msg ?? undefined }
                );
                return out;
              }
            }
          } catch {
            // Fall back to text reply
          }
        }

        await ctx.reply(out);
        return out;
      } catch (err) {
        const msg = `❌ Wikipedia lookup failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 13. .spotifysong
  {
    name: 'spotifysong',
    category: 'media',
    description: 'Spotify track link ya song name se high quality MP3 audio + cover art download kare',
    usage: 'spotifysong <song name or open.spotify.com/track/...>',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 5,
    execute: async (ctx) => {
      const raw = ctx.text.trim();
      if (!raw) {
        const msg = `Usage: \`${ctx.prefix}spotifysong Blinding Lights\` or \`${ctx.prefix}spotifysong https://open.spotify.com/track/...\``;
        await ctx.reply(msg);
        return msg;
      }

      let trackTitle = '';
      let artistName = '';
      let albumName = '';
      let artworkUrl = '';
      let searchQuery = raw;

      // Resolve Spotify track link metadata via Spotify oEmbed + OpenGraph
      const spotifyMatch = raw.match(/https?:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/[A-Za-z0-9]+[^\s]*/i);
      if (spotifyMatch) {
        const spUrl = spotifyMatch[0].split('?')[0];
        try {
          const oeRes = await fetch(
            `https://open.spotify.com/oembed?url=${encodeURIComponent(spUrl)}`,
            { headers: { 'User-Agent': BROWSER_UA }, signal: AbortSignal.timeout(8000) }
          );
          if (oeRes.ok) {
            const oe = (await oeRes.json()) as { title?: string; thumbnail_url?: string };
            if (oe.title) trackTitle = oe.title.trim();
            if (oe.thumbnail_url) artworkUrl = oe.thumbnail_url;
          }
          const pageRes = await fetch(spUrl, {
            headers: { 'User-Agent': BROWSER_UA },
            signal: AbortSignal.timeout(8000),
          });
          if (pageRes.ok) {
            const html = await pageRes.text();
            const descMatch = html.match(/<meta[^>]+name="description"[^>]+content="([^"]+)"/i);
            const titleMatch = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i);
            if (titleMatch?.[1] && !trackTitle) trackTitle = decodeHtmlEntities(titleMatch[1]);
            if (descMatch?.[1]) {
              const descClean = decodeHtmlEntities(descMatch[1]);
              const parts = descClean.split('·').map((s) => s.trim());
              if (parts[0]) artistName = parts[0].replace(/^Listen to\s+.*?\s+on Spotify\.\s*/i, '').trim();
              if (parts.length >= 2 && /song/i.test(parts[1]) && parts[2]) {
                // Spotify pattern: "Artist · Song · Year"
              }
            }
          }
        } catch {
          // Proceed with fallback metadata lookup
        }
        if (trackTitle) {
          searchQuery = artistName ? `${trackTitle} ${artistName}` : trackTitle;
        }
      }

      // Enrich track metadata from iTunes Search API if plain song name or missing artist
      try {
        const itunesRes = await fetch(
          `https://itunes.apple.com/search?term=${encodeURIComponent(searchQuery)}&entity=song&limit=1`,
          { signal: AbortSignal.timeout(7000) }
        );
        if (itunesRes.ok) {
          const it = (await itunesRes.json()) as {
            results?: Array<{
              trackName?: string;
              artistName?: string;
              collectionName?: string;
              artworkUrl100?: string;
            }>;
          };
          const first = it.results?.[0];
          if (first) {
            if (!trackTitle && first.trackName) trackTitle = first.trackName;
            if (!artistName && first.artistName) artistName = first.artistName;
            if (first.collectionName) albumName = first.collectionName;
            if (!artworkUrl && first.artworkUrl100) {
              artworkUrl = first.artworkUrl100.replace(/100x100bb\.jpg$/, '600x600bb.jpg');
            }
          }
        }
      } catch {
        // Non-fatal metadata enrichment
      }

      const finalQuery = trackTitle && artistName ? `${trackTitle} ${artistName} official audio` : searchQuery;

      if (!ctx.sock || ctx.isSimulated) {
        const preview = [
          `🎧 *Spotify Track Match*`,
          `🎵 *Track:* ${trackTitle || searchQuery}`,
          artistName ? `👤 *Artist:* ${artistName}` : '',
          albumName ? `💿 *Album:* ${albumName}` : '',
          `🔍 *Audio Stream Query:* ${finalQuery}`,
        ]
          .filter(Boolean)
          .join('\n');
        await ctx.reply(preview);
        return preview;
      }

      await ctx.reply(`🎧 *Fetching Spotify track:* ${trackTitle || searchQuery}...`);
      try {
        const dl = await downloadYouTubePlayAudio(finalQuery);
        let coverBuffer = dl.thumbnailBuffer;
        if (artworkUrl) {
          try {
            const artRes = await fetch(artworkUrl, { signal: AbortSignal.timeout(7000) });
            if (artRes.ok) {
              const ab = Buffer.from(await artRes.arrayBuffer());
              if (ab.length > 512) coverBuffer = ab;
            }
          } catch {
            // Keep YouTube thumbnail fallback
          }
        }

        const caption = [
          `🎧 *${trackTitle || dl.track.title}*`,
          artistName || dl.track.author ? `👤 *Artist:* ${artistName || dl.track.author}` : '',
          albumName ? `💿 *Album:* ${albumName}` : '',
          `⏱️ *Duration:* ${dl.track.durationText || 'Audio'}`,
          ``,
          `_${loadConfig().botName} Music Gateway_`,
        ]
          .filter(Boolean)
          .join('\n');

        if (coverBuffer) {
          await ctx.sock.sendMessage(
            ctx.chatId,
            { image: coverBuffer, caption },
            { quoted: ctx.msg ?? undefined }
          );
        } else {
          await ctx.reply(caption);
        }

        await ctx.sock.sendMessage(
          ctx.chatId,
          {
            audio: dl.audioBuffer,
            mimetype: dl.mimetype || 'audio/mpeg',
            ptt: false,
            fileName: `${(trackTitle || dl.track.title).replace(/[^\w\s.-]+/g, '').trim() || 'spotifysong'}.mp3`,
          },
          { quoted: ctx.msg ?? undefined }
        );

        return `Delivered Spotify MP3 "${trackTitle || dl.track.title}".`;
      } catch (err) {
        const msg = `❌ Spotify song download failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 14. .hack
  {
    name: 'hack',
    category: 'general',
    description: 'Doston ke sath funny prank terminal hack simulation chalaye (100% entertainment)',
    usage: 'hack [@user | name]',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 3,
    execute: async (ctx) => {
      const candidates = ctx.msg ? extractRawTargetCandidates(ctx.msg, ctx.args) : [];
      const firstTargetJid = candidates.find((c) => c.includes('@'));
      const targetName =
        (firstTargetJid && (lookupKnownUserName(firstTargetJid) || `@${jidUserPart(firstTargetJid)}`)) ||
        ctx.text.trim() ||
        ctx.pushName ||
        'Target User';

      const fakeIp = `192.168.${Math.floor(Math.random() * 220) + 10}.${Math.floor(Math.random() * 240) + 2}`;
      const battery = Math.floor(Math.random() * 68) + 12;
      const secretFoods = [
        'Secret 2 AM Biryani stash location',
        '347 unwashed chai mugs history',
        'Unfinished gym membership from 2022',
        '890 memes saved without posting',
        'Last seen turned off since 2021',
      ];
      const finding = secretFoods[Math.floor(Math.random() * secretFoods.length)];

      const out = [
        `💻 *FADI-OS TERMINAL v9.4 [PRANK]*`,
        `──────────────────────`,
        `🎯 *Target:* ${targetName}`,
        `🌐 *Node IP:* \`${fakeIp}\` (Chai-Router-5G)`,
        `🔋 *Battery:* ${battery}%`,
        `[██████████] 100% — Firewall Bypassed`,
        `📂 *Extracted File:* _${finding}_`,
        `──────────────────────`,
        `⚠️ _100% harmless fun prank — no real device was accessed!_`,
      ].join('\n');

      if (ctx.sock && !ctx.isSimulated && firstTargetJid) {
        await ctx.sock.sendMessage(
          ctx.chatId,
          { text: out, mentions: [firstTargetJid] },
          { quoted: ctx.msg ?? undefined }
        );
        return out;
      }

      await ctx.reply(out);
      return out;
    },
  },

  // 15. .couple
  {
    name: 'couple',
    category: 'general',
    description: 'Group ke 2 random members (ya diye gaye names) ka fun couple compatibility match banaye',
    usage: 'couple [name1 & name2]',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 3,
    execute: async (ctx) => {
      const score = Math.floor(Math.random() * 46) + 55;
      const bars = Math.round(score / 10);
      const meter = `${'❤️'.repeat(Math.min(10, bars))}${'🤍'.repeat(Math.max(0, 10 - bars))}`;
      const verdict =
        score >= 90
          ? 'Made for each other! Rishta pakka samjho 💍'
          : score >= 75
            ? 'Super chemistry & chai dates vibes ☕✨'
            : 'Cute chaotic duo — endless banter guaranteed 😂';

      if (ctx.isGroup && ctx.sock && !ctx.isSimulated && !ctx.text.trim()) {
        try {
          const meta = await getCachedGroupMetadata(ctx.sock, ctx.chatId);
          const botJids = await getBotJids(ctx.sock);
          const participants = (meta?.participants || [])
            .filter((p) => !participantMatchesAny(p, botJids))
            .map((p) => normalizeBareJid(p.id))
            .filter(Boolean);

          const pool = participants.length >= 2
            ? participants
            : (meta?.participants || []).map((p) => normalizeBareJid(p.id)).filter(Boolean);

          if (pool.length >= 2) {
            const i1 = Math.floor(Math.random() * pool.length);
            let i2 = Math.floor(Math.random() * pool.length);
            if (i2 === i1) i2 = (i1 + 1) % pool.length;
            const p1 = pool[i1];
            const p2 = pool[i2];

            const msg = [
              `💘 *Group Couple Match*`,
              ``,
              `👑 @${jidUserPart(p1)}  💞  @${jidUserPart(p2)}`,
              ``,
              `📊 *Match Score:* *${score}%*`,
              `${meter}`,
              `💬 _${verdict}_`,
            ].join('\n');

            await ctx.sock.sendMessage(
              ctx.chatId,
              { text: msg, mentions: [p1, p2] },
              { quoted: ctx.msg ?? undefined }
            );
            return msg;
          }
        } catch {
          // Fall back to text names below
        }
      }

      const raw = ctx.text.trim();
      const parts = raw.split(/\s*(?:&|\+|and|,|x)\s*/i).filter(Boolean);
      const name1 = parts[0] || ctx.pushName || 'Player 1';
      const name2 = parts[1] || 'Mystery Crush';

      const msg = [
        `💘 *Couple Compatibility Match*`,
        ``,
        `👑 *${name1}*  💞  *${name2}*`,
        ``,
        `📊 *Match Score:* *${score}%*`,
        `${meter}`,
        `💬 _${verdict}_`,
      ].join('\n');

      await ctx.reply(msg);
      return msg;
    },
  },

  // 16. .dare
  {
    name: 'dare',
    category: 'general',
    description: 'Group chat ke liye random funny dare challenge de',
    usage: 'dare',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 2,
    execute: async (ctx) => {
      const idx = Math.floor(Math.random() * DARES_LIST.length);
      const dareText = DARES_LIST[idx];
      const msg = [
        `🔥 *FADI KING MD — DARE CHALLENGE #${idx + 1}*`,
        ``,
        `🎯 *Challenge for ${ctx.pushName || 'You'}:*`,
        `${dareText}`,
        ``,
        `_Complete it honestly — no backing out!_`,
      ].join('\n');
      await ctx.reply(msg);
      return msg;
    },
  },

  // 17. .tts2
  {
    name: 'tts2',
    category: 'media',
    description: 'Doosri alag deep/male narrator voice mein text ko voice note banaye',
    usage: 'tts2 [lang] <text> (or reply to message)',
    ownerOnly: false,
    paidOnly: false,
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

      if (!textToSpeak) textToSpeak = quotedText;

      if (!textToSpeak) {
        const msg = `Usage: \`${ctx.prefix}tts2 Assalamualaikum dosto\` or \`${ctx.prefix}tts2 en Hello world\` (or reply to text).`;
        await ctx.reply(msg);
        return msg;
      }

      if (!ctx.sock || ctx.isSimulated) {
        const lang = langHint || (/[\u0600-\u06FF]/.test(textToSpeak) ? 'ur' : 'en-GB');
        const msg = `[Simulated TTS2 Deep Voice (${lang})]: "${textToSpeak.slice(0, 120)}"`;
        await ctx.reply(msg);
        return msg;
      }

      try {
        const voice = await synthesizeTts2VoiceNote(textToSpeak, langHint);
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
        return `TTS2 (${voice.voiceLabel}) voice note sent (${voice.lang}, ${voice.seconds || 1}s).`;
      } catch (err) {
        const msg = `❌ TTS2 failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 18. .igstalk
  {
    name: 'igstalk',
    category: 'general',
    description: 'Public Instagram username ki profile stats, bio aur HD DP dikhaye',
    usage: 'igstalk <username>',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 4,
    execute: async (ctx) => {
      const rawUser = ctx.args[0]?.trim() || ctx.text.trim();
      const username = rawUser
        .replace(/^https?:\/\/(?:www\.)?instagram\.com\//i, '')
        .split(/[/?#]/)[0]
        .replace(/^@+/, '')
        .trim();

      if (!username || !/^[A-Za-z0-9._]{1,30}$/.test(username)) {
        const msg = `Usage: \`${ctx.prefix}igstalk cristiano\``;
        await ctx.reply(msg);
        return msg;
      }

      try {
        let fullName = '';
        let bio = '';
        let followers: unknown = 'N/A';
        let following: unknown = 'N/A';
        let posts: unknown = 'N/A';
        let verified = false;
        let isPrivate = false;
        let avatarUrl = '';

        // Tier 1: Instagram Web Profile Info API
        try {
          const apiRes = await fetch(
            `https://i.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`,
            {
              headers: {
                'User-Agent': BROWSER_UA,
                'x-ig-app-id': '936619743392459',
                Accept: 'application/json',
                Referer: `https://www.instagram.com/${username}/`,
              },
              signal: AbortSignal.timeout(10_000),
            }
          );
          if (apiRes.ok) {
            const json = (await apiRes.json()) as {
              data?: {
                user?: {
                  full_name?: string;
                  biography?: string;
                  is_verified?: boolean;
                  is_private?: boolean;
                  profile_pic_url_hd?: string;
                  profile_pic_url?: string;
                  edge_followed_by?: { count?: number };
                  edge_follow?: { count?: number };
                  edge_owner_to_timeline_media?: { count?: number };
                };
              };
            };
            const u = json.data?.user;
            if (u) {
              fullName = u.full_name || '';
              bio = u.biography || '';
              followers = formatCompactCount(u.edge_followed_by?.count);
              following = formatCompactCount(u.edge_follow?.count);
              posts = formatCompactCount(u.edge_owner_to_timeline_media?.count);
              verified = Boolean(u.is_verified);
              isPrivate = Boolean(u.is_private);
              avatarUrl = u.profile_pic_url_hd || u.profile_pic_url || '';
            }
          }
        } catch {
          // Try HTML metadata fallback below
        }

        // Tier 2: Direct Instagram public page OG meta extraction
        if (!fullName && followers === 'N/A') {
          const htmlRes = await fetch(`https://www.instagram.com/${encodeURIComponent(username)}/`, {
            headers: {
              'User-Agent': BROWSER_UA,
              'Accept-Language': 'en-US,en;q=0.9',
            },
            signal: AbortSignal.timeout(10_000),
          });
          if (htmlRes.status === 404) {
            const msg = `Instagram account @${username} was not found.`;
            await ctx.reply(msg);
            return msg;
          }
          if (htmlRes.ok) {
            const html = await htmlRes.text();
            const ogDesc = html.match(/<meta[^>]+property="og:description"[^>]+content="([^"]+)"/i)?.[1];
            const ogTitle = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i)?.[1];
            const ogImage = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i)?.[1];
            if (ogTitle) {
              fullName = decodeHtmlEntities(ogTitle).replace(/\(@[^)]+\).*$/i, '').trim();
            }
            if (ogImage) {
              avatarUrl = decodeHtmlEntities(ogImage);
            }
            if (ogDesc) {
              const decoded = decodeHtmlEntities(ogDesc);
              const statsMatch = decoded.match(/([\d.,KMB]+)\s+Followers,\s+([\d.,KMB]+)\s+Following,\s+([\d.,KMB]+)\s+Posts/i);
              if (statsMatch) {
                followers = statsMatch[1];
                following = statsMatch[2];
                posts = statsMatch[3];
              }
            }
          }
        }

        if (!fullName && followers === 'N/A' && !avatarUrl) {
          const msg = `Could not fetch @${username} right now (Instagram may be rate-limiting public profile lookups from this server IP).`;
          await ctx.reply(msg);
          return msg;
        }

        const out = [
          `📸 *Instagram Profile — @${username}* ${verified ? '☑️' : ''}`,
          fullName ? `• *Name:* ${fullName}` : '',
          `• *Followers:* ${followers} | *Following:* ${following}`,
          `• *Posts:* ${posts}`,
          `• *Account:* ${isPrivate ? '🔒 Private' : '🌐 Public'}`,
          bio ? `• *Bio:* ${bio.slice(0, 260)}` : '',
          `• *URL:* https://www.instagram.com/${username}/`,
        ]
          .filter(Boolean)
          .join('\n');

        if (ctx.sock && !ctx.isSimulated && avatarUrl) {
          try {
            const picRes = await fetch(avatarUrl, {
              headers: { 'User-Agent': BROWSER_UA, Referer: 'https://www.instagram.com/' },
              signal: AbortSignal.timeout(8000),
            });
            if (picRes.ok) {
              const buf = Buffer.from(await picRes.arrayBuffer());
              if (buf.length > 512) {
                await ctx.sock.sendMessage(
                  ctx.chatId,
                  { image: buf, caption: out },
                  { quoted: ctx.msg ?? undefined }
                );
                return out;
              }
            }
          } catch {
            // Fall back to text reply
          }
        }

        await ctx.reply(out);
        return out;
      } catch (err) {
        const msg = `❌ Instagram lookup failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 19. .ttstalk
  {
    name: 'ttstalk',
    category: 'general',
    description: 'Public TikTok username ki followers, likes, videos aur profile DP dikhaye',
    usage: 'ttstalk <username>',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 4,
    execute: async (ctx) => {
      const rawUser = ctx.args[0]?.trim() || ctx.text.trim();
      const username = rawUser
        .replace(/^https?:\/\/(?:www\.)?tiktok\.com\/@?/i, '')
        .split(/[/?#]/)[0]
        .replace(/^@+/, '')
        .trim();

      if (!username || !/^[A-Za-z0-9._]{2,32}$/.test(username)) {
        const msg = `Usage: \`${ctx.prefix}ttstalk khaby.lame\``;
        await ctx.reply(msg);
        return msg;
      }

      try {
        let nickname = '';
        let uniqueId = username;
        let bio = '';
        let verified = false;
        let avatarUrl = '';
        let followers = 'N/A';
        let following = 'N/A';
        let likes = 'N/A';
        let videos = 'N/A';

        // Tier 1: TikWM User Info API
        try {
          const wmRes = await fetch(
            `https://www.tikwm.com/api/user/info?unique_id=${encodeURIComponent(username)}`,
            {
              headers: {
                'User-Agent': BROWSER_UA,
                Accept: 'application/json',
                Referer: 'https://www.tikwm.com/',
              },
              signal: AbortSignal.timeout(10_000),
            }
          );
          if (wmRes.ok) {
            const json = (await wmRes.json()) as {
              code?: number;
              data?: {
                user?: {
                  uniqueId?: string;
                  nickname?: string;
                  signature?: string;
                  verified?: boolean;
                  avatarLarger?: string;
                  avatarMedium?: string;
                };
                stats?: {
                  followerCount?: number;
                  followingCount?: number;
                  heartCount?: number;
                  heart?: number;
                  videoCount?: number;
                };
              };
            };
            if (json.code === 0 && json.data?.user) {
              const u = json.data.user;
              const s = json.data.stats || {};
              nickname = u.nickname || '';
              uniqueId = u.uniqueId || username;
              bio = u.signature || '';
              verified = Boolean(u.verified);
              avatarUrl = u.avatarLarger || u.avatarMedium || '';
              followers = formatCompactCount(s.followerCount);
              following = formatCompactCount(s.followingCount);
              likes = formatCompactCount(s.heartCount ?? s.heart);
              videos = formatCompactCount(s.videoCount);
            }
          }
        } catch {
          // Fall through to TikTok webpage rehydration
        }

        // Tier 2: Direct TikTok Webpage Rehydration JSON
        if (!nickname && followers === 'N/A') {
          const ttRes = await fetch(`https://www.tiktok.com/@${encodeURIComponent(username)}`, {
            headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9' },
            signal: AbortSignal.timeout(10_000),
          });
          if (ttRes.ok) {
            const html = await ttRes.text();
            const m = html.match(/<script[^>]+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/i);
            if (m?.[1]) {
              const parsed = JSON.parse(m[1]) as {
                __DEFAULT_SCOPE__?: {
                  'webapp.user-detail'?: {
                    userInfo?: {
                      user?: {
                        uniqueId?: string;
                        nickname?: string;
                        signature?: string;
                        verified?: boolean;
                        avatarLarger?: string;
                      };
                      stats?: {
                        followerCount?: number;
                        followingCount?: number;
                        heartCount?: number;
                        videoCount?: number;
                      };
                    };
                  };
                };
              };
              const ui = parsed?.__DEFAULT_SCOPE__?.['webapp.user-detail']?.userInfo;
              if (ui?.user) {
                nickname = ui.user.nickname || '';
                uniqueId = ui.user.uniqueId || username;
                bio = ui.user.signature || '';
                verified = Boolean(ui.user.verified);
                avatarUrl = ui.user.avatarLarger || '';
                followers = formatCompactCount(ui.stats?.followerCount);
                following = formatCompactCount(ui.stats?.followingCount);
                likes = formatCompactCount(ui.stats?.heartCount);
                videos = formatCompactCount(ui.stats?.videoCount);
              }
            }
          }
        }

        if (!nickname && followers === 'N/A') {
          const msg = `TikTok user @${username} could not be found or is unavailable.`;
          await ctx.reply(msg);
          return msg;
        }

        const out = [
          `🎵 *TikTok Profile — @${uniqueId}* ${verified ? '☑️' : ''}`,
          nickname ? `• *Nickname:* ${nickname}` : '',
          `• *Followers:* ${followers} | *Following:* ${following}`,
          `• *Total Likes:* ${likes} | *Videos:* ${videos}`,
          bio ? `• *Bio:* ${bio.slice(0, 260)}` : '',
          `• *Profile:* https://www.tiktok.com/@${uniqueId}`,
        ]
          .filter(Boolean)
          .join('\n');

        if (ctx.sock && !ctx.isSimulated && avatarUrl) {
          try {
            const picRes = await fetch(avatarUrl, {
              headers: { 'User-Agent': BROWSER_UA },
              signal: AbortSignal.timeout(8000),
            });
            if (picRes.ok) {
              const buf = Buffer.from(await picRes.arrayBuffer());
              if (buf.length > 512) {
                await ctx.sock.sendMessage(
                  ctx.chatId,
                  { image: buf, caption: out },
                  { quoted: ctx.msg ?? undefined }
                );
                return out;
              }
            }
          } catch {
            // Fall back to text reply
          }
        }

        await ctx.reply(out);
        return out;
      } catch (err) {
        const msg = `❌ TikTok lookup failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },

  // 20. .truecaller
  {
    name: 'truecaller',
    category: 'general',
    description: 'Phone number ka international country, carrier, timezone aur Truecaller caller check dikhaye',
    usage: 'truecaller <phone number e.g. +923001234567>',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 3,
    execute: async (ctx) => {
      const rawArg = ctx.text.trim();
      const targetCandidates = ctx.msg ? extractRawTargetCandidates(ctx.msg, ctx.args) : [];
      const fallbackMention = targetCandidates[0] ? jidUserPart(targetCandidates[0]) : '';
      const rawPhone = rawArg || fallbackMention;

      if (!rawPhone) {
        const msg = `Usage: \`${ctx.prefix}truecaller +923001234567\``;
        await ctx.reply(msg);
        return msg;
      }

      let digits = rawPhone.replace(/\D/g, '');
      if (digits.startsWith('03') && digits.length === 11) {
        digits = `92${digits.slice(1)}`;
      }
      if (digits.length < 7 || digits.length > 15) {
        const msg = `Invalid phone number "${rawPhone}". Include country code (e.g. \`+923001234567\`).`;
        await ctx.reply(msg);
        return msg;
      }

      // Longest prefix match for country metadata & carrier
      const sortedCountries = [...COUNTRY_DIAL_MAP].sort((a, b) => b.code.length - a.code.length);
      const countryMatch = sortedCountries.find((c) => digits.startsWith(c.code));
      const carrierMatch = countryMatch?.carriers?.find((c) => c.prefix.test(digits))?.name;

      let callerName = '';
      let spamScore: number | undefined;
      let callerSource = '';

      const tcToken = (process.env.TRUECALLER_API_TOKEN || '').trim();
      if (tcToken) {
        try {
          const tcRes = await fetch(
            `https://search5-noneu.truecaller.com/v2/search?q=${encodeURIComponent(`+${digits}`)}&countryCode=${countryMatch?.iso || 'PK'}&type=4&encoding=json`,
            {
              headers: {
                Authorization: `Bearer ${tcToken}`,
                'User-Agent': 'Truecaller/13.20.7 (Android;13)',
              },
              signal: AbortSignal.timeout(9000),
            }
          );
          if (tcRes.ok) {
            const tcJson = (await tcRes.json()) as {
              data?: Array<{ name?: string; spamInfo?: { spamScore?: number } }>;
            };
            const first = tcJson.data?.[0];
            if (first?.name) {
              callerName = first.name;
              spamScore = first.spamInfo?.spamScore;
              callerSource = 'Truecaller Directory';
            }
          }
        } catch {
          // Fall back to WhatsApp/carrier metadata
        }
      }

      if (!callerName) {
        const knownWaName = lookupKnownUserName(`${digits}@s.whatsapp.net`);
        if (knownWaName) {
          callerName = knownWaName;
          callerSource = 'Seen WhatsApp Profile';
        }
      }

      const out = [
        `📞 *Caller & Number Lookup — +${digits}*`,
        `• *E.164 Format:* \`+${digits}\``,
        callerName
          ? `• *Caller Name:* *${callerName}* (${callerSource})`
          : `• *Caller Name:* Not publicly listed${tcToken ? '' : ' _(Set `TRUECALLER_API_TOKEN` for full live Truecaller names)_'}`,
        countryMatch
          ? `• *Country:* ${countryMatch.flag} ${countryMatch.country} (+${countryMatch.code})`
          : `• *Country:* International (+${digits.slice(0, 3)})`,
        carrierMatch ? `• *Network / Carrier:* ${carrierMatch}` : '',
        countryMatch?.tz ? `• *Timezone:* ${countryMatch.tz}` : '',
        typeof spamScore === 'number' ? `• *Spam Reports:* ${spamScore}` : '',
        `• *WhatsApp Direct:* https://wa.me/${digits}`,
      ]
        .filter(Boolean)
        .join('\n');

      await ctx.reply(out);
      return out;
    },
  },

  // 21. .emojimix
  {
    name: 'emojimix',
    category: 'media',
    description: '2 emojis ko mix karke Google Emoji Kitchen sticker banaye',
    usage: 'emojimix 😂+🔥 (or emojimix 😎 ❤️)',
    ownerOnly: false,
    paidOnly: false,
    cooldownSeconds: 3,
    execute: async (ctx) => {
      const raw = ctx.text.trim();
      const emojis = splitGraphemeEmojis(raw);
      if (emojis.length < 2) {
        const msg = `Provide 2 emojis to mix! Example: \`${ctx.prefix}emojimix 😂+🔥\` or \`${ctx.prefix}emojimix 😎 ❤️\`.`;
        await ctx.reply(msg);
        return msg;
      }

      const [e1, e2] = emojis;
      try {
        const kitchenPng = await fetchGoogleEmojiKitchenPng(e1, e2);
        const pngBuf = kitchenPng || (await renderEmojiMixFallbackPng(e1, e2));
        const cfg = loadConfig();
        const webpBuf = await convertMediaToWebpSticker(pngBuf, false);
        const finalSticker = injectWebpStickerExif(
          webpBuf,
          cfg.botName || 'FADI KING MD',
          `${e1} + ${e2} Mix`,
          [e1, e2]
        );

        if (!ctx.sock || ctx.isSimulated) {
          const msg = `🎭 Mixed ${e1} + ${e2} via ${kitchenPng ? 'Google Emoji Kitchen' : 'SVG Mashup'} (${finalSticker.length} bytes WebP).`;
          await ctx.reply(msg);
          return msg;
        }

        await ctx.sock.sendMessage(
          ctx.chatId,
          { sticker: finalSticker },
          { quoted: ctx.msg ?? undefined }
        );
        return `EmojiMix sticker sent (${e1} + ${e2}).`;
      } catch (err) {
        const msg = `❌ EmojiMix failed: ${(err as Error).message}`;
        await ctx.reply(msg);
        return msg;
      }
    },
  },
];

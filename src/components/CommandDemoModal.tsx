import { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCheck,
  EyeOff,
  FileAudio,
  Image as ImageIcon,
  Monitor,
  Play,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Video,
  X,
} from 'lucide-react';

interface PublicCommandEntry {
  name: string;
  category: string;
  description: string;
  usage: string;
  ownerOnly: boolean;
  paidOnly?: boolean;
  groupOnly: boolean;
}

type BubbleMediaKind =
  | 'photo'
  | 'viewonce'
  | 'sticker'
  | 'voice'
  | 'video'
  | 'audio'
  | 'poll'
  | 'vcard';

interface LiveActionSpec {
  commandInput: string;
  activationReply: string;
  liveTriggerSender?: string;
  liveTriggerText?: string;
  liveTriggerMedia?: BubbleMediaKind;
  deleteTriggerAfterMs?: number;
  deletedNoticeText?: string;
  reactionOnTrigger?: string;
  markTriggerRead?: boolean;
  liveBotFollowUp?: string;
  liveBotMedia?: BubbleMediaKind;
  liveSummary: string;
}

interface ChatMessageItem {
  id: string;
  side: 'owner' | 'member' | 'bot';
  senderLabel?: string;
  text: string;
  media?: BubbleMediaKind;
  deleted?: boolean;
  deletedText?: string;
  reaction?: string;
  ticks?: 'sent' | 'read';
}

const FEATURED_COMMAND_ORDER = [
  'antilink',
  'ai',
  'autoreact',
  'vv',
  'antidel',
  'antivirus',
  'antiscam',
  'autoread',
  's',
  'toimg',
  'voicechg',
  'play',
  'tiktok',
  'welcome2',
  'kick',
  'muteuser',
  'slowmode',
  'antitag',
  'nofwd',
  'nostick',
  'antimedia',
  'antipaymsg',
  'antiadmin',
  'noraid',
  'antiakick',
  'gcstatusdel',
  'pair',
  'menu',
  'ping',
  'alive',
  'afkon',
  'reminder',
  'mode',
  'online',
  'poll',
  'tagall',
  'hidetag',
  'paymsg',
  'save',
];

const LIVE_COMMAND_DEMOS: Record<string, LiveActionSpec> = {
  antilink: {
    commandInput: '.antilink warn',
    activationReply: 'Group Antilink turned ON (Auto-Delete + 3 Warnings -> Auto Kick).',
    liveTriggerSender: 'Bilal (+92300...)',
    liveTriggerText: 'Join fast: https://chat.whatsapp.com/SpamGroup99',
    deleteTriggerAfterMs: 650,
    deletedNoticeText: 'Message deleted by FADI KING MD',
    liveBotFollowUp:
      '@Bilal Links are not allowed here!\nWarning 1/3 issued (3 warnings = auto-kick).',
    liveSummary: 'After .antilink warn turns ON, any link posted by a member is deleted live and warned.',
  },
  ai: {
    commandInput: '.ai on',
    activationReply:
      'Group AI Auto-Reply: ON\nActive in this group — replying to incoming messages with @mention.',
    liveTriggerSender: 'Usman (+92321...)',
    liveTriggerText: 'Yar coding start karne ke liye best language kaunsi hai?',
    liveBotFollowUp:
      '@Usman As an AI assistant, Python or JavaScript is best to start — Python for fast logic & AI, JavaScript for websites and apps!',
    liveSummary: 'After .ai on, every question in that group gets an automatic AI reply mentioning the sender.',
  },
  autoreact: {
    commandInput: '.autoreact on',
    activationReply: 'All-in-One Smart Auto-React turned ON (mood, salam, funny, links & media).',
    liveTriggerSender: 'Hamza (+92333...)',
    liveTriggerText: 'Assalamualaikum everyone! Jumma Mubarak',
    reactionOnTrigger: '🤲',
    liveSummary: 'After .autoreact on, incoming messages receive mood-matched emoji reactions automatically.',
  },
  vv: {
    commandInput: '.vv',
    activationReply: 'Unwrapping replied View-Once media...',
    liveTriggerSender: 'Ayesha (+92312...)',
    liveTriggerText: 'View-Once Photo',
    liveTriggerMedia: 'viewonce',
    liveBotFollowUp: 'View-Once Photo unwrapped cleanly for Owner:',
    liveBotMedia: 'photo',
    liveSummary: 'Replying .vv to a locked View-Once photo or video reveals it as normal viewable media.',
  },
  antidel: {
    commandInput: '.antidel on',
    activationReply: 'Group Anti-Delete turned ON. Deleted messages will be recovered automatically.',
    liveTriggerSender: 'Zain (+92345...)',
    liveTriggerText: 'Kal 9 baje urgent meeting cancel ho gayi hai.',
    deleteTriggerAfterMs: 700,
    deletedNoticeText: 'Sender deleted this message for everyone',
    liveBotFollowUp:
      'Anti-Delete Recovered Message\nFrom: @Zain\nText: "Kal 9 baje urgent meeting cancel ho gayi hai."',
    liveSummary: 'When someone deletes their message for everyone, Anti-Delete restores it instantly in chat.',
  },
  antivirus: {
    commandInput: '.antivirus on',
    activationReply:
      'Group Anti-Virus & Zero-Day Shield turned ON!\nCrash payloads & unicode bombs are auto-neutralized.',
    liveTriggerSender: 'Unknown (+92399...)',
    liveTriggerText: '[65KB Invisible Unicode Crash Bomb Payload]',
    deleteTriggerAfterMs: 550,
    deletedNoticeText: 'Crash payload neutralized & deleted',
    liveBotFollowUp:
      'Zero-Day Threat Neutralized!\n• Attacker +92399... removed & blacklisted\n• Group stayed 100% crash-free',
    liveSummary: 'Crash bugs and invisible unicode bombs are wiped before freezing phones, and attackers are kicked.',
  },
  antiscam: {
    commandInput: '.antiscam on',
    activationReply: 'Group Anti-Scam Shield turned ON (blocks abuse, scam links & vulgar stickers).',
    liveTriggerSender: 'Spammer (+92301...)',
    liveTriggerText: 'Free 50,000 PKR claim now! Send OTP fast...',
    deleteTriggerAfterMs: 650,
    deletedNoticeText: 'Scam message auto-deleted',
    liveBotFollowUp: '@Spammer Scam/spam content removed! Warning 1/3.',
    liveSummary: 'Scam text, abusive words, and inappropriate stickers are automatically removed in groups.',
  },
  autoread: {
    commandInput: '.autoread on',
    activationReply: 'Human-paced Auto-Read turned ON (900ms-2200ms natural read delay).',
    liveTriggerSender: 'Saad (+92315...)',
    liveTriggerText: 'Bhai online ho? Message check karo.',
    markTriggerRead: true,
    liveSummary: 'Incoming messages automatically shift from grey ticks to blue read ticks after a natural delay.',
  },
  s: {
    commandInput: '.s',
    activationReply: 'Converting replied photo into 512x512 WebP sticker...',
    liveTriggerSender: 'Owner / User',
    liveTriggerText: 'Photo attached for sticker',
    liveTriggerMedia: 'photo',
    liveBotFollowUp: 'Sticker Ready (Pack: FADI KING MD):',
    liveBotMedia: 'sticker',
    liveSummary: 'Replying .s to any photo or short video turns it straight into a WhatsApp sticker.',
  },
  toimg: {
    commandInput: '.toimg',
    activationReply: 'Converting replied sticker back to PNG image...',
    liveTriggerSender: 'User',
    liveTriggerText: 'Sticker attached',
    liveTriggerMedia: 'sticker',
    liveBotFollowUp: 'Converted high-resolution image:',
    liveBotMedia: 'photo',
    liveSummary: 'Replying .toimg to any sticker extracts it back into a saveable PNG photo.',
  },
  voicechg: {
    commandInput: '.voicechg soft',
    activationReply: 'Processing voice note with female preset "Soft"...',
    liveTriggerSender: 'User',
    liveTriggerText: 'Original Voice Note (0:08)',
    liveTriggerMedia: 'voice',
    liveBotFollowUp: 'Converted Realistic Female PTT Voice Note:',
    liveBotMedia: 'voice',
    liveSummary: 'Turns your voice note into a realistic female PTT voice note directly in chat.',
  },
  play: {
    commandInput: '.play Pasoori',
    activationReply: 'Searching & preparing MP3 stream for "Pasoori"...',
    liveBotFollowUp: 'Pasoori — Ali Sethi x Shae Gill (3:44)\nSent playable audio track:',
    liveBotMedia: 'audio',
    liveSummary: 'Finds the requested song and delivers playable audio inside WhatsApp.',
  },
  tiktok: {
    commandInput: '.tiktok https://vt.tiktok.com/ZSN...',
    activationReply: 'Fetching watermark-free HD TikTok video...',
    liveBotFollowUp: 'TikTok HD Video (No Watermark) Ready:',
    liveBotMedia: 'video',
    liveSummary: 'Downloads TikTok videos cleanly without watermarks right into chat.',
  },
  welcome2: {
    commandInput: '.welcome2 on',
    activationReply: 'Group Image Welcome Card (.welcome2) turned ON!',
    liveTriggerSender: 'Group Event',
    liveTriggerText: '+923081122334 joined the group via invite link',
    liveBotFollowUp:
      'Welcome @923081122334 to Elite Group!\nMember #148 | "Khush aamdeed, mehfil aap se roshan hai."',
    liveBotMedia: 'photo',
    liveSummary: 'New members automatically receive a DP welcome image card with custom greeting.',
  },
  kick: {
    commandInput: '.kick @troublemaker',
    activationReply: 'Removing @troublemaker from the group...',
    liveBotFollowUp: '@troublemaker (+92300...) has been removed from the group.',
    liveSummary: 'Immediately removes the mentioned or replied member from the group.',
  },
  muteuser: {
    commandInput: '.muteuser @spammer 10m',
    activationReply: '@spammer muted for 10 minutes. Their messages will be auto-deleted.',
    liveTriggerSender: 'Spammer (+92304...)',
    liveTriggerText: 'Testing if I can still chat here...',
    deleteTriggerAfterMs: 600,
    deletedNoticeText: 'Auto-deleted (User muted for 10m)',
    liveSummary: 'Any message sent by a muted member is deleted automatically until their timer expires.',
  },
  slowmode: {
    commandInput: '.slowmode 30',
    activationReply: 'Group Slow Mode set to 30 seconds between messages for non-admins.',
    liveTriggerSender: 'Member (+92311...)',
    liveTriggerText: 'Sending second message after 4s...',
    deleteTriggerAfterMs: 600,
    deletedNoticeText: 'Deleted by Slow Mode (26s remaining)',
    liveSummary: 'Prevents rapid group flooding by deleting back-to-back messages inside the cooldown window.',
  },
  antitag: {
    commandInput: '.antitag on',
    activationReply: 'Anti-Status-Mention turned ON for this group.',
    liveTriggerSender: 'Member (+92322...)',
    liveTriggerText: '[Mentioned entire group inside WhatsApp Status]',
    deleteTriggerAfterMs: 600,
    deletedNoticeText: 'Status mention removed',
    liveBotFollowUp: '@Member Status mentions in this group are blocked!',
    liveSummary: 'Automatically deletes annoying @group status-mention forwards.',
  },
  nofwd: {
    commandInput: '.nofwd on',
    activationReply: 'Anti-Forward Guard turned ON for non-admins.',
    liveTriggerSender: 'Member (+92334...)',
    liveTriggerText: '[Forwarded many times] Breaking viral chain message...',
    deleteTriggerAfterMs: 600,
    deletedNoticeText: 'Forwarded message deleted',
    liveSummary: 'Blocks forwarded chain messages and spam forwards from regular members.',
  },
  nostick: {
    commandInput: '.nostick on',
    activationReply: 'Anti-Sticker Guard turned ON. Non-admin stickers will be deleted.',
    liveTriggerSender: 'Member (+92319...)',
    liveTriggerText: 'Sent a sticker',
    liveTriggerMedia: 'sticker',
    deleteTriggerAfterMs: 650,
    deletedNoticeText: 'Sticker deleted by Anti-Sticker guard',
    liveSummary: 'Stops sticker flooding by deleting stickers sent by non-admins.',
  },
  antimedia: {
    commandInput: '.antimedia on',
    activationReply: 'Anti-Media Guard turned ON. Non-admin photos/videos will be auto-deleted.',
    liveTriggerSender: 'Member (+92341...)',
    liveTriggerText: 'Sent an image',
    liveTriggerMedia: 'photo',
    deleteTriggerAfterMs: 650,
    deletedNoticeText: 'Media deleted by Anti-Media guard',
    liveSummary: 'Keeps group chat text-only by removing non-admin photos, videos, and files.',
  },
  antipaymsg: {
    commandInput: '.antipaymsg on',
    activationReply: 'Anti-PayMsg Guard turned ON. Fake payment/order cards will be removed.',
    liveTriggerSender: 'Scammer (+92309...)',
    liveTriggerText: '[Fake Payment Request Card: PKR 5,000]',
    deleteTriggerAfterMs: 600,
    deletedNoticeText: 'Payment card deleted & scammer removed',
    liveSummary: 'Auto-deletes fake payment request cards and order spam in groups.',
  },
  antiadmin: {
    commandInput: '.antiadmin on',
    activationReply: 'Anti-Admin Guard turned ON! Only Creator or Bot Owner can promote admins.',
    liveTriggerSender: 'Group Event',
    liveTriggerText: 'Co-Admin promoted +92305... to Admin without permission',
    liveBotFollowUp: 'Anti-Admin Triggered: Unauthorized promotion auto-demoted!',
    liveSummary: 'Protects group hierarchy by immediately demoting unauthorized admin promotions.',
  },
  noraid: {
    commandInput: '.noraid on',
    activationReply: 'Anti-KickAll (No-Raid) Shield turned ON!',
    liveTriggerSender: 'Group Event',
    liveTriggerText: 'Rogue admin started removing multiple members rapidly',
    liveBotFollowUp: 'No-Raid Triggered: Rogue admin demoted immediately to stop group raid!',
    liveSummary: 'Detects mass-kick raids and strips admin rights from the attacker automatically.',
  },
  antiakick: {
    commandInput: '.antikick on',
    activationReply: 'Anti-Admin-Kick Shield turned ON!',
    liveTriggerSender: 'Group Event',
    liveTriggerText: 'Admin A removed Admin B from the group',
    liveBotFollowUp:
      'Anti-Admin-Kick Triggered: Admin B re-added & restored as Admin; Attacker A demoted!',
    liveSummary: 'Automatically rescues kicked admins and demotes the rogue admin.',
  },
  gcstatusdel: {
    commandInput: '.gcstatusdel kick',
    activationReply: 'Group Status & Link Auto-Remove turned ON (Delete + Kick).',
    liveTriggerSender: 'Member (+92314...)',
    liveTriggerText: '[Posted Group Status Story]',
    deleteTriggerAfterMs: 600,
    deletedNoticeText: 'Group status removed',
    liveBotFollowUp: '@Member removed for posting unauthorized Group Status!',
    liveSummary: 'Deletes unauthorized group status posts immediately and removes offenders.',
  },
  pair: {
    commandInput: '.pair 923001234567',
    activationReply:
      'VIP Pairing Code Ready\n• Target: +923001234567\n• Code: K8M4-P2Q9\n• Enter in Linked Devices > Link with phone number.',
    liveBotFollowUp: 'Device +923001234567 linked! Connected Multi-Device session active.',
    liveSummary: 'Generates a live 8-digit pairing code and links a new Multi-Device session.',
  },
  menu: {
    commandInput: '.menu',
    activationReply:
      'FADI KING MD Menu\n• 37 Public Commands + 92 Owner Controls\n• Forwarded via Official WhatsApp Channel card',
    liveBotMedia: 'photo',
    liveSummary: 'Shows the full categorized menu with the configured channel card and DP.',
  },
  ping: {
    commandInput: '.ping',
    activationReply: 'FADI KING MD Pong\n• Handler Latency: 0.42 ms\n• Inbound Delta: 16 ms',
    liveSummary: 'Checks real-time bot speed and message latency.',
  },
  alive: {
    commandInput: '.alive',
    activationReply:
      'FADI KING MD is Online\n• Uptime: 16h 40m | Mode: PUBLIC\n• Memory: 138 MB | Anti-Ban: Active',
    liveSummary: 'Reports live bot uptime, memory footprint, and connection status.',
  },
  afkon: {
    commandInput: '.afkon Busy in meeting',
    activationReply: 'AFK Mode Enabled — Reason: "Busy in meeting"',
    liveTriggerSender: 'Friend (+92317...)',
    liveTriggerText: '@Owner bhai call uthao urgent kaam hai',
    liveBotFollowUp: '@Owner is currently AFK\n• Reason: Busy in meeting\n• Away for: 2m 10s',
    liveSummary: 'When someone mentions you while AFK is ON, the bot auto-replies with your reason and duration.',
  },
  reminder: {
    commandInput: '.reminder 10m Check orders',
    activationReply: 'Reminder Scheduled: "Check orders" in 10 minutes.',
    liveBotFollowUp: 'Reminder Triggered: @Owner "Check orders" (10m timer completed!)',
    liveSummary: 'Schedules persistent reminders that survive restarts and ping you on time.',
  },
  mode: {
    commandInput: '.mode self',
    activationReply: 'Bot Mode switched to PRIVATE (Owner Only).',
    liveTriggerSender: 'Public User (+92306...)',
    liveTriggerText: '.menu',
    liveBotFollowUp: '[Ignored cleanly — Private Mode blocks non-owner commands]',
    liveSummary: 'Locks all bot commands exclusively to the Bot Owner while in Private Mode.',
  },
  online: {
    commandInput: '.online on',
    activationReply: 'Always-Online stealth mode ON (natural 50-75s jittered presence updates).',
    liveSummary: 'Maintains active WhatsApp availability naturally without robotic 20s pings.',
  },
  poll: {
    commandInput: '.poll Best Time? | 8 PM | 10 PM',
    activationReply: 'Created live WhatsApp Poll in group:',
    liveBotMedia: 'poll',
    liveSummary: 'Sends an interactive native WhatsApp Poll directly into the group.',
  },
  tagall: {
    commandInput: '.tagall Meeting at 9 PM',
    activationReply: 'Tagging all 42 group members:\n@Ali @Bilal @Usman @Hamza @Zain ...',
    liveSummary: 'Mentions every member of the group cleanly in a single formatted message.',
  },
  hidetag: {
    commandInput: '.hidetag Important announcement!',
    activationReply: 'Important announcement!\n[All 42 members notified silently via hidden mentions]',
    liveSummary: 'Notifies every member in the group without cluttering chat with @phone tags.',
  },
  paymsg: {
    commandInput: '.paymsg $50 | https://example.com | VIP Renewal',
    activationReply:
      'Encrypted PayMsg Card delivered to Open Groups with Admin-Delete Lock enabled!',
    liveSummary: 'Sends protected request-payment cards that group admins cannot delete.',
  },
  save: {
    commandInput: '.save',
    activationReply: 'Forwarding replied status/view-once media to your private Inbox...',
    liveTriggerSender: 'Contact Status',
    liveTriggerText: 'Status Video / Photo',
    liveTriggerMedia: 'viewonce',
    liveBotFollowUp: 'Saved privately to your WhatsApp IB!',
    liveBotMedia: 'photo',
    liveSummary: 'Downloads any replied status or view-once item privately into Owner DM.',
  },
};

function buildSampleInputFromUsage(cmd: PublicCommandEntry, prefix: string): string {
  const curated = LIVE_COMMAND_DEMOS[cmd.name.toLowerCase()];
  if (curated) {
    return prefix === '.' ? curated.commandInput : curated.commandInput.replace(/^\./, prefix);
  }
  const usage = String(cmd.usage || cmd.name).trim();
  const exampleUsage = usage
    .replace(/<number>/gi, '923001234567')
    .replace(/<@user[^>]*>/gi, '@member')
    .replace(/@user/gi, '@member')
    .replace(/<on\|off[^>]*>/gi, 'on')
    .replace(/on\/off/gi, 'on')
    .replace(/open\/close/gi, 'open')
    .replace(/<text[^>]*>|<message[^>]*>|<query[^>]*>/gi, 'Hello from FADI KING MD')
    .replace(/<url[^>]*>|<link[^>]*>/gi, 'https://example.com')
    .replace(/<duration>/gi, '10m')
    .replace(/<seconds[^>]*>/gi, '15')
    .replace(/\[.*?\]|\(.*?\)/g, '')
    .trim();

  const cleanBody =
    exampleUsage.startsWith('.') || exampleUsage.startsWith(prefix)
      ? exampleUsage.replace(/^[./!]/, '')
      : exampleUsage || cmd.name;
  return `${prefix}${cleanBody}`;
}

function formatCategoryLabel(cat: string): string {
  switch (cat) {
    case 'general':
      return 'Core';
    case 'vip':
      return 'VIP & Pairing';
    case 'group':
      return 'Group Guard';
    case 'media':
      return 'Media & Tools';
    case 'owner':
      return 'Owner Control';
    default:
      return 'Bot Command';
  }
}

function resolveLiveSpec(cmd: PublicCommandEntry, prefix: string): LiveActionSpec {
  const lower = cmd.name.toLowerCase();
  const curated = LIVE_COMMAND_DEMOS[lower];
  if (curated) {
    return {
      ...curated,
      commandInput: buildSampleInputFromUsage(cmd, prefix),
    };
  }

  const commandInput = buildSampleInputFromUsage(cmd, prefix);
  const desc = String(cmd.description || '').trim() || `Executes ${prefix}${lower}.`;

  if (cmd.category === 'group') {
    return {
      commandInput,
      activationReply: `${prefix}${lower} applied to group.\n• Status: Active in current group`,
      liveTriggerSender: 'Group Activity',
      liveTriggerText: `Event matching ${prefix}${lower} detected in group`,
      liveBotFollowUp: `Live Result: ${desc}`,
      liveSummary: desc,
    };
  }

  if (cmd.category === 'owner') {
    return {
      commandInput,
      activationReply: `${prefix}${lower} activated & saved in database.\n• Effect: ${desc}`,
      liveBotFollowUp: `Live Status: ${prefix}${lower} is now actively protecting & managing bot behavior.`,
      liveSummary: desc,
    };
  }

  return {
    commandInput,
    activationReply: `Running ${commandInput}...`,
    liveBotFollowUp: `Output ready: ${desc}`,
    liveSummary: desc,
  };
}

const FALLBACK_COMMANDS: PublicCommandEntry[] = FEATURED_COMMAND_ORDER.map((name) => ({
  name,
  category:
    name === 'pair'
      ? 'vip'
      : [
            'antilink',
            'antiscam',
            'welcome2',
            'kick',
            'muteuser',
            'slowmode',
            'antitag',
            'nofwd',
            'nostick',
            'antimedia',
            'antipaymsg',
            'antiadmin',
            'noraid',
            'antiakick',
            'gcstatusdel',
            'poll',
            'tagall',
            'hidetag',
            'antidel',
          ].includes(name)
        ? 'group'
        : ['s', 'toimg', 'voicechg', 'play', 'tiktok', 'vv', 'save', 'paymsg'].includes(name)
          ? 'media'
          : ['ai', 'antivirus', 'autoreact', 'autoread', 'mode', 'online'].includes(name)
            ? 'owner'
            : 'general',
  description: LIVE_COMMAND_DEMOS[name]?.liveSummary || `Runs .${name}`,
  usage: LIVE_COMMAND_DEMOS[name]?.commandInput.slice(1) || name,
  ownerOnly: ![
    'menu',
    'ai',
    'pair',
    'ping',
    'alive',
    's',
    'toimg',
    'voicechg',
    'play',
    'tiktok',
  ].includes(name),
  paidOnly: ![
    'menu',
    'ai',
    'pair',
    'ping',
    'alive',
    's',
    'toimg',
    'voicechg',
    'play',
    'tiktok',
  ].includes(name),
  groupOnly: false,
}));

function BubbleVisualMedia({ kind }: { kind: BubbleMediaKind }) {
  switch (kind) {
    case 'viewonce':
      return (
        <div className="mt-1.5 flex items-center gap-2 px-3 py-2 rounded-xl bg-black/30 border border-white/15 text-xs text-sky-200">
          <EyeOff className="w-4 h-4 shrink-0 text-sky-300" />
          <span className="font-medium">1 View-Once Photo (Locked)</span>
        </div>
      );
    case 'photo':
      return (
        <div className="mt-1.5 rounded-xl overflow-hidden border border-white/15 bg-gradient-to-br from-[#2B1D4E] via-[#1B1333] to-[#0D1F2D] p-3 flex items-center gap-3">
          <span className="w-10 h-10 rounded-lg bg-white/10 flex items-center justify-center shrink-0">
            <ImageIcon className="w-5 h-5 text-[#DDD6FE]" />
          </span>
          <div className="min-w-0">
            <div className="text-xs font-semibold text-white truncate">HD Image Preview</div>
            <div className="text-[11px] text-[#C4BFE0]">1080 × 1080 · Viewable Media</div>
          </div>
        </div>
      );
    case 'sticker':
      return (
        <div className="mt-1.5 w-28 h-24 rounded-2xl border border-dashed border-[#A78BFA]/55 bg-gradient-to-br from-[#7C3AED]/25 to-[#0EA5E9]/20 flex flex-col items-center justify-center gap-1 text-center p-2">
          <ShieldCheck className="w-6 h-6 text-[#EDE9FE]" />
          <span className="text-[10px] font-semibold text-white">512×512 WebP</span>
          <span className="text-[9px] text-[#C4B5FD]">FADI KING MD</span>
        </div>
      );
    case 'voice':
      return (
        <div className="mt-1.5 flex items-center gap-2.5 px-3 py-2 rounded-xl bg-black/30 border border-white/12">
          <span className="w-7 h-7 rounded-full bg-emerald-500/25 flex items-center justify-center shrink-0">
            <Play className="w-3.5 h-3.5 text-emerald-300 fill-emerald-300" />
          </span>
          <div className="flex items-center gap-0.5 flex-1">
            {[3, 6, 10, 7, 12, 8, 5, 11, 9, 6, 10, 4, 7, 5].map((h, i) => (
              <span
                key={i}
                style={{ height: `${h + 4}px` }}
                className="w-1 rounded-full bg-emerald-300/80"
              />
            ))}
          </div>
          <span className="text-[11px] font-mono tabular-nums text-[#C4BFE0]">0:08</span>
        </div>
      );
    case 'audio':
      return (
        <div className="mt-1.5 flex items-center gap-2.5 px-3 py-2 rounded-xl bg-black/30 border border-white/12">
          <FileAudio className="w-5 h-5 text-[#A78BFA] shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium text-white truncate">Pasoori.mp3</div>
            <div className="text-[10px] text-[#A9A2C8]">3:44 · 320 kbps Audio</div>
          </div>
        </div>
      );
    case 'video':
      return (
        <div className="mt-1.5 flex items-center gap-2.5 px-3 py-2.5 rounded-xl bg-gradient-to-r from-[#1E1438] to-[#0F2430] border border-white/15">
          <Video className="w-5 h-5 text-sky-300 shrink-0" />
          <div className="min-w-0">
            <div className="text-xs font-medium text-white">HD Video Ready (No Watermark)</div>
            <div className="text-[10px] text-[#C4BFE0]">MP4 · 1080p</div>
          </div>
        </div>
      );
    case 'poll':
      return (
        <div className="mt-1.5 rounded-xl bg-black/30 border border-white/12 p-2.5 space-y-1.5 text-xs">
          <div className="font-semibold text-white">Best Time?</div>
          <div className="flex items-center justify-between px-2 py-1 rounded bg-white/[0.06]">
            <span>8 PM</span>
            <span className="font-mono tabular-nums text-emerald-300">68%</span>
          </div>
          <div className="flex items-center justify-between px-2 py-1 rounded bg-white/[0.04]">
            <span>10 PM</span>
            <span className="font-mono tabular-nums text-[#C4BFE0]">32%</span>
          </div>
        </div>
      );
    case 'vcard':
      return (
        <div className="mt-1.5 px-3 py-2 rounded-xl bg-black/30 border border-white/12 text-xs text-white">
          Contact vCard Ready (.vcf)
        </div>
      );
  }
}

interface CommandDemoModalProps {
  open: boolean;
  onClose: () => void;
  prefix?: string;
}

export function CommandDemoModal({
  open,
  onClose,
  prefix = '.',
}: CommandDemoModalProps) {
  const [commands, setCommands] = useState<PublicCommandEntry[]>(FALLBACK_COMMANDS);
  const [slideIndex, setSlideIndex] = useState(0);
  const [composerText, setComposerText] = useState('');
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [botTyping, setBotTyping] = useState(false);
  const chatScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void fetch('/api/public/commands', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { ok?: boolean; commands?: PublicCommandEntry[] } | null) => {
        if (cancelled || !data?.ok || !Array.isArray(data.commands) || data.commands.length === 0) {
          return;
        }
        const priorityIndex = new Map(FEATURED_COMMAND_ORDER.map((n, idx) => [n, idx]));
        const sorted = [...data.commands].sort((a, b) => {
          const pa = priorityIndex.has(a.name.toLowerCase())
            ? priorityIndex.get(a.name.toLowerCase())!
            : 9999;
          const pb = priorityIndex.has(b.name.toLowerCase())
            ? priorityIndex.get(b.name.toLowerCase())!
            : 9999;
          return pa - pb;
        });
        setCommands(sorted);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [open]);

  const currentCmd = commands[slideIndex % Math.max(1, commands.length)] || commands[0];
  const currentSpec = useMemo(
    () => (currentCmd ? resolveLiveSpec(currentCmd, prefix) : null),
    [currentCmd, prefix]
  );

  useEffect(() => {
    if (!open) return;
    setSlideIndex(0);
    setComposerText('');
    setMessages([]);
    setBotTyping(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !currentCmd || !currentSpec) return;

    let cancelled = false;
    const timers: number[] = [];
    const schedule = (fn: () => void, ms: number) => {
      const id = window.setTimeout(() => {
        if (!cancelled) fn();
      }, ms);
      timers.push(id);
    };

    const fullText = currentSpec.commandInput;
    const baseId = `${currentCmd.name}-${slideIndex}-${Date.now()}`;

    // Clear screen cleanly for each live demonstration so the user watches the exact Cause -> Live Effect flow
    setComposerText('');
    setBotTyping(false);
    setMessages([]);

    // Pre-show context message if command replies to an existing message (like .vv, .s, .toimg, .voicechg, .save)
    const isQuotedMediaFlow = ['vv', 's', 'toimg', 'voicechg', 'save'].includes(
      currentCmd.name.toLowerCase()
    );
    if (isQuotedMediaFlow && currentSpec.liveTriggerText) {
      setMessages([
        {
          id: `${baseId}-ctx`,
          side: 'member',
          senderLabel: currentSpec.liveTriggerSender,
          text: currentSpec.liveTriggerText,
          media: currentSpec.liveTriggerMedia,
        },
      ]);
    }

    const charIntervalMs = Math.max(
      36,
      Math.min(68, Math.floor(950 / Math.max(1, fullText.length)))
    );
    let charPos = 0;

    const runPostTypingSequence = () => {
      // 1. Send command bubble
      setComposerText('');
      setMessages((prev) => [
        ...prev,
        {
          id: `${baseId}-cmd`,
          side: 'owner',
          senderLabel: (currentCmd.paidOnly ?? currentCmd.ownerOnly) ? 'Paired Owner' : 'WhatsApp User',
          text: fullText,
        },
      ]);
      setBotTyping(true);

      // 2. Bot confirms / activates command
      schedule(() => {
        setBotTyping(false);
        setMessages((prev) => [
          ...prev,
          {
            id: `${baseId}-act`,
            side: 'bot',
            text: currentSpec.activationReply,
          },
        ]);

        // 3. Demonstrate the LIVE real-world action right on screen!
        if (!isQuotedMediaFlow && currentSpec.liveTriggerText) {
          const trigId = `${baseId}-trig`;
          schedule(() => {
            setMessages((prev) => [
              ...prev,
              {
                id: trigId,
                side: 'member',
                senderLabel: currentSpec.liveTriggerSender || 'Group Member',
                text: currentSpec.liveTriggerText!,
                media: currentSpec.liveTriggerMedia,
                ticks: currentSpec.markTriggerRead ? 'sent' : undefined,
              },
            ]);

            // Trigger live mutation: delete spam/crash, pop reaction, or turn ticks blue
            const mutDelay = currentSpec.deleteTriggerAfterMs || 650;
            schedule(() => {
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === trigId
                    ? {
                        ...m,
                        ...(currentSpec.deleteTriggerAfterMs
                          ? {
                              deleted: true,
                              deletedText:
                                currentSpec.deletedNoticeText || 'Deleted by FADI KING MD',
                            }
                          : {}),
                        ...(currentSpec.reactionOnTrigger
                          ? { reaction: currentSpec.reactionOnTrigger }
                          : {}),
                        ...(currentSpec.markTriggerRead ? { ticks: 'read' as const } : {}),
                      }
                    : m
                )
              );

              if (currentSpec.liveBotFollowUp || currentSpec.liveBotMedia) {
                schedule(() => {
                  setMessages((prev) => [
                    ...prev,
                    {
                      id: `${baseId}-follow`,
                      side: 'bot',
                      text: currentSpec.liveBotFollowUp || '',
                      media: currentSpec.liveBotMedia,
                    },
                  ]);
                  schedule(() => {
                    setSlideIndex((prev) => (prev + 1) % commands.length);
                  }, 2500);
                }, 420);
              } else {
                schedule(() => {
                  setSlideIndex((prev) => (prev + 1) % commands.length);
                }, 2200);
              }
            }, mutDelay);
          }, 700);
        } else if (currentSpec.liveBotFollowUp || currentSpec.liveBotMedia) {
          schedule(() => {
            setMessages((prev) => [
              ...prev,
              {
                id: `${baseId}-follow`,
                side: 'bot',
                text: currentSpec.liveBotFollowUp || '',
                media: currentSpec.liveBotMedia,
              },
            ]);
            schedule(() => {
              setSlideIndex((prev) => (prev + 1) % commands.length);
            }, 2500);
          }, 680);
        } else {
          schedule(() => {
            setSlideIndex((prev) => (prev + 1) % commands.length);
          }, 2200);
        }
      }, 650);
    };

    const typeNextChar = () => {
      if (cancelled) return;
      charPos += 1;
      setComposerText(fullText.slice(0, charPos));
      if (charPos < fullText.length) {
        schedule(typeNextChar, charIntervalMs);
      } else {
        schedule(runPostTypingSequence, 280);
      }
    };

    schedule(typeNextChar, 220);

    return () => {
      cancelled = true;
      for (const id of timers) window.clearTimeout(id);
    };
  }, [open, currentCmd, currentSpec, slideIndex, commands.length]);

  useEffect(() => {
    if (chatScrollRef.current) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
    }
  }, [messages, botTyping]);

  if (!open || !currentCmd || !currentSpec) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/80 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="fkmd-live-screen-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-[26px] bg-[#0B0816] border border-white/[0.14] shadow-[0_28px_80px_rgba(0,0,0,0.88),0_0_40px_rgba(139,92,246,0.18)] overflow-hidden flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Screen Header */}
        <div className="px-4 sm:px-5 py-3.5 bg-[#120D24] border-b border-white/[0.08] flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-9 h-9 rounded-full bg-[#8B5CF6]/20 border border-[#C4B5FD]/35 flex items-center justify-center shrink-0">
              <Monitor className="w-4 h-4 text-[#DDD6FE]" />
            </span>
            <div className="min-w-0">
              <h2
                id="fkmd-live-screen-title"
                className="text-sm sm:text-base font-semibold text-white truncate"
              >
                FADI KING MD Live Screen
              </h2>
              <div className="flex items-center gap-1.5 text-[11px] text-[#A9A2C8] truncate">
                <span className="font-mono text-[#DDD6FE]">
                  {prefix}
                  {currentCmd.name}
                </span>
                <span aria-hidden="true">·</span>
                <span>{formatCategoryLabel(currentCmd.category)}</span>
                <span aria-hidden="true">·</span>
                <span className={(currentCmd.paidOnly ?? currentCmd.ownerOnly) ? 'text-amber-300' : 'text-emerald-300'}>
                  {(currentCmd.paidOnly ?? currentCmd.ownerOnly) ? 'Paired Owner Only' : 'Public'}
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  {(slideIndex % commands.length) + 1}/{commands.length}
                </span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close Live Screen"
            className="p-2 rounded-full bg-white/[0.06] hover:bg-white/[0.14] border border-white/[0.08] text-white transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Auto-Playing WhatsApp Live Action Screen */}
        <div
          ref={chatScrollRef}
          className="px-4 py-4 h-[350px] sm:h-[385px] overflow-y-auto space-y-2.5 bg-[#0B141A]"
        >
          {messages.map((item) => {
            if (item.side === 'owner') {
              return (
                <div key={item.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl rounded-tr-sm bg-[#005C4B] border border-emerald-400/20 px-3.5 py-2 text-xs sm:text-sm text-white shadow-sm">
                    {item.senderLabel && (
                      <div className="text-[10px] text-emerald-200/80 mb-0.5">
                        {item.senderLabel}
                      </div>
                    )}
                    <div className="font-mono">{item.text}</div>
                  </div>
                </div>
              );
            }

            if (item.side === 'member') {
              return (
                <div key={item.id} className="flex justify-start">
                  <div className="relative max-w-[88%]">
                    <div
                      className={`rounded-2xl rounded-tl-sm px-3.5 py-2 text-xs sm:text-[13px] border transition-colors ${
                        item.deleted
                          ? 'bg-rose-950/35 border-rose-400/30 text-rose-200'
                          : 'bg-[#1D2830] border-white/[0.1] text-[#E2E8F0]'
                      }`}
                    >
                      {item.senderLabel && (
                        <div className="text-[10px] font-semibold text-sky-300 mb-0.5">
                          {item.senderLabel}
                        </div>
                      )}
                      {item.deleted ? (
                        <div className="flex items-center gap-1.5 text-xs italic text-rose-200">
                          <Trash2 className="w-3.5 h-3.5 shrink-0 text-rose-300" />
                          <span>{item.deletedText || 'Message deleted'}</span>
                        </div>
                      ) : (
                        <>
                          {item.text && <div>{item.text}</div>}
                          {item.media && <BubbleVisualMedia kind={item.media} />}
                        </>
                      )}
                      {item.ticks && (
                        <div className="mt-1 flex items-center justify-end gap-1 text-[10px]">
                          <CheckCheck
                            className={`w-3.5 h-3.5 transition-colors ${
                              item.ticks === 'read' ? 'text-[#53BDEB]' : 'text-[#8696A0]'
                            }`}
                          />
                          <span
                            className={
                              item.ticks === 'read' ? 'text-[#53BDEB]' : 'text-[#8696A0]'
                            }
                          >
                            {item.ticks === 'read' ? 'Read' : 'Delivered'}
                          </span>
                        </div>
                      )}
                    </div>
                    {item.reaction && (
                      <span className="inline-flex items-center justify-center px-1.5 py-0.5 rounded-full bg-[#202C33] border border-white/15 text-xs shadow -mt-2 ml-2">
                        {item.reaction}
                      </span>
                    )}
                  </div>
                </div>
              );
            }

            return (
              <div key={item.id} className="flex justify-start">
                <div className="max-w-[90%] rounded-2xl rounded-tl-sm bg-[#1F2C34] border border-[#A78BFA]/25 px-3.5 py-2.5 text-xs sm:text-[13px] leading-relaxed text-[#F1F5F9] whitespace-pre-line shadow-sm">
                  <div className="flex items-center gap-1 text-[10px] font-semibold text-[#C4B5FD] mb-0.5">
                    {item.text.toLowerCase().includes('threat') ||
                    item.text.toLowerCase().includes('warning') ? (
                      <ShieldAlert className="w-3 h-3 text-amber-300" />
                    ) : null}
                    <span>FADI KING MD</span>
                  </div>
                  {item.text && <div>{item.text}</div>}
                  {item.media && <BubbleVisualMedia kind={item.media} />}
                </div>
              </div>
            );
          })}

          {botTyping && (
            <div className="flex justify-start">
              <div className="rounded-2xl rounded-tl-sm bg-[#1F2C34] border border-white/[0.08] px-3.5 py-2 text-xs text-[#A9A2C8]">
                FADI KING MD is typing...
              </div>
            </div>
          )}
        </div>

        {/* Live Action Explanation Strip */}
        <div className="px-4 sm:px-5 py-2.5 bg-[#100B20] border-t border-white/[0.08] text-xs text-[#D5D0ED] leading-relaxed">
          <span className="font-semibold text-white">Live Result: </span>
          {currentSpec.liveSummary}
        </div>

        {/* Auto-Typing Message Composer Bar */}
        <div className="px-4 py-3 bg-[#090613] border-t border-white/[0.08]">
          <div className="min-h-[42px] px-4 py-2 rounded-full bg-[#151026] border border-white/[0.12] flex items-center text-xs sm:text-sm font-mono text-white">
            {composerText ? (
              <span>
                {composerText}
                <span className="inline-block w-[2px] h-4 bg-[#A78BFA] align-middle ml-0.5 animate-pulse" />
              </span>
            ) : (
              <span className="text-[#6F6894] font-sans text-xs">
                Auto-typing next command...
              </span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

import { generalCommands } from './general.ts';
import { vipCommands } from './vip.ts';
import { groupCommands } from './group.ts';
import { mediaCommands } from './media.ts';
import { ownerCommands } from './owner.ts';
import { publicPackCommands } from './publicPack.ts';
import type { BotCommand } from './types.ts';

const PUBLIC_COMMAND_NAMES = new Set([
  'menu',
  'ping',
  'alive',
  'owner',
  'jid',
  'botlink',
  'pair',
  's',
  'toimg',
  'info',
  'tts',
  'voicechg',
  'qr',
  'calc',
  'say',
  'quote',
  'tr',
  'weather',
  'wa',
  'bassboost',
  'sinfo',
  'ai',
  'roast',
  'factcheck',
  'summarize',
  'grammar',
  'checklink',
  'poetry',
  'bio',
  'cricket',
  'play',
  'yt',
  'fb',
  'twitter',
  'pinterest',
  'tiktok',
  'ig',
  // 21 newly added public commands
  'quran',
  'namaz',
  'dua',
  'removebg',
  'hd',
  'ttp',
  'take',
  'blur',
  'apk',
  'google',
  'img',
  'wiki',
  'spotifysong',
  'hack',
  'couple',
  'dare',
  'tts2',
  'igstalk',
  'ttstalk',
  'truecaller',
  'emojimix',
]);

const allCommands: BotCommand[] = [
  ...generalCommands,
  ...vipCommands,
  ...groupCommands,
  ...mediaCommands,
  ...ownerCommands,
  ...publicPackCommands,
];

const commandMap = new Map<string, BotCommand>();
for (const cmd of allCommands) {
  const canonical = cmd.name.toLowerCase();
  if (PUBLIC_COMMAND_NAMES.has(canonical)) {
    cmd.ownerOnly = false;
    cmd.paidOnly = false;
  } else {
    cmd.ownerOnly = true;
    cmd.paidOnly = true;
  }
  commandMap.set(canonical, cmd);
  if (cmd.aliases) {
    for (const alias of cmd.aliases) {
      commandMap.set(alias.toLowerCase(), cmd);
    }
  }
}

export function getAllCommands(): BotCommand[] {
  return allCommands;
}

export function findCommand(name: string): BotCommand | undefined {
  return commandMap.get(name.toLowerCase());
}

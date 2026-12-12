export type ConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'qr_ready'
  | 'pairing_ready'
  | 'connected'
  | 'logged_out'
  | 'disconnected';

export type VipTier = 'owner' | 'diamond' | 'gold';

export type CommandCategory = 'general' | 'vip' | 'group' | 'media' | 'owner';

export type LiveMediaType = 'none' | 'image' | 'video';

export type AlertLevel = 'info' | 'important' | 'urgent';

export type JarvisOutputMode = 'text_only' | 'voice_only' | 'both';

export type KeyConfigSource = 'database' | 'env' | 'default' | 'none';

export type VoiceDiagnosticStatus =
  | 'untested'
  | 'ok'
  | 'paid_plan_required'
  | 'voice_not_found'
  | 'invalid_key'
  | 'quota_or_rate_limit'
  | 'missing_key'
  | 'error';

export interface VoiceDiagnosticView {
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

export interface AdminAiSettingsView {
  geminiConfigured: boolean;
  geminiPreview: string | null;
  geminiSource: KeyConfigSource;
  elevenLabsConfigured: boolean;
  elevenLabsPreview: string | null;
  elevenLabsSource: KeyConfigSource;
  elevenLabsVoiceId: string;
  voiceIdSource: KeyConfigSource;
  voiceDiagnostic?: VoiceDiagnosticView;
  jarvisOutputMode: JarvisOutputMode;
  ibAssistantEnabled: boolean;
  jarvisEnabled: boolean;
  aiEnabled: boolean;
  groupActivations?: Array<{ groupId: string; aiEnabled: boolean }>;
  dbEngine: 'mongodb+sqlite' | 'postgres+sqlite' | 'sqlite';
  persistentVolumeMounted: boolean;
  mongoConfigured?: boolean;
  mongoReady?: boolean;
  mongoDbName?: string | null;
  railwayApiConfigured: boolean;
  updatedAt: string | null;
}

export interface LiveScreenState {
  active: boolean;
  title: string;
  message: string;
  mediaType: LiveMediaType;
  mediaUrl: string;
  updatedAt: string;
}

export interface PortalBannerState {
  enabled: boolean;
  mediaType: LiveMediaType;
  mediaUrl: string;
  caption: string;
  updatedAt: string;
}

export interface AdminAlert {
  id: string;
  title: string;
  message: string;
  level: AlertLevel;
  createdAt: string;
}

export interface PublicStateResponse {
  bot: {
    status: ConnectionStatus;
    qrDataUrl: string | null;
    pairingCode: string | null;
    vipOnlyPairing: boolean;
    prefix: string;
    botName: string;
    ownerNumber?: string;
    ownerName?: string;
    activePaidUsersCount: number;
  };
  portalBanner: PortalBannerState;
  liveScreen: LiveScreenState;
  alerts: AdminAlert[];
}

export interface BotConfigView {
  botName: string;
  ownerNumber: string;
  ownerName: string;
  prefix: string;
  mode: 'public' | 'self';
  vipOnlyPairing: boolean;
  maxPairAttempts: number;
  pairWindowMinutes: number;
  pairCooldownSeconds: number;
  cmdCooldownSeconds: number;
  groupCmdCooldownSeconds: number;
  tagCooldownSeconds: number;
  tagMaxPerHour: number;
  autoReadMessages: boolean;
  autoStatusSeen: boolean;
  autoTyping: boolean;
  autoRecording: boolean;
  broadcastDelayMs: number;
  broadcastDelayMinMs: number;
  broadcastDelayMaxMs: number;
  maxBroadcastTargets: number;
  maxReconnectAttempts: number;
  humanDelayEnabled: boolean;
  humanDelayMinMs: number;
  humanDelayMaxMs: number;
  autoJoinGroupInvite: string;
  autoJoinChannelInvite: string;
  sendConnectSelfMessage: boolean;
  anticallGlobal: boolean;
  antiScamGlobal: boolean;
  antiScamBlockAllStickers: boolean;
  antiStatusMentionGlobal: boolean;
  antiVirusGlobal?: boolean;
  autoForwardIbToOpenGcs: boolean;
  autoReact: boolean;
  aiEnabled: boolean;
  ibAssistantEnabled?: boolean;
  jarvisEnabled?: boolean;
  jarvisOutputMode?: JarvisOutputMode;
  alwaysOnline?: boolean;
  stickerPack: string;
  stickerAuthor: string;
  menuImageUrl: string;
  menuChannelJid: string;
  menuChannelName: string;
  menuChannelUrl: string;
  botPortalUrl?: string;
  welcomeMessage?: string;
  goodbyeMessage?: string;
  paidUsers?: string[];
  effectivePaidUsers?: string[];
}

export interface BlockedCallerEntry {
  jid: string;
  phone: string;
  label?: string;
  addedAt: string;
}

export interface VirusBlacklistEntry {
  jid: string;
  number: string;
  categories: string[];
  reason: string;
  chatId: string;
  blockedAt: string;
  hits: number;
}

export interface ActiveSessionInfo {
  sessionId: string;
  phone: string;
  status: ConnectionStatus;
  connectedUser?: { id: string; name: string; phone: string };
  lastPairingCode?: string;
  createdAt: string;
}

export interface LogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'security' | 'cmd';
  module: string;
  message: string;
}

export interface PairingAuditEntry {
  id: string;
  number: string;
  status: 'authorized' | 'denied' | 'rate_limited' | 'error';
  reason: string;
  codePreview?: string;
  source: 'dashboard' | 'whatsapp_cmd';
  timestamp: string;
}

export interface BotStatusResponse {
  bot: {
    status: ConnectionStatus;
    qrDataUrl: string | null;
    pairingCode: string | null;
    pairingPhone: string | null;
    connectedUser: { id: string; name: string; phone: string } | null;
    lastError: string | null;
    reconnectAttempts: number;
    hasSavedCreds: boolean;
    uptimeSeconds: number;
    subSessions: ActiveSessionInfo[];
    persistedSessions: string[];
  };
  config: BotConfigView;
  aiSettings?: AdminAiSettingsView;
  database?: {
    engine: 'mongodb+sqlite' | 'postgres+sqlite' | 'sqlite';
    dataDir: string;
    sessionDir: string;
    persistentVolumeMounted: boolean;
    mongoConfigured: boolean;
    postgresConfigured: boolean;
  };
  stats: {
    serverOnline: boolean;
    botOnline: boolean;
    activeVips: number;
    activePaidUsersCount: number;
    paidUsers: Array<{
      number: string;
      name: string;
      tier: VipTier | 'paired';
      online?: boolean;
      pairingCount: number;
      lastPairedAt?: string;
    }>;
    totalPairings: number;
    commandCount: number;
    activeBlocks: number;
  };
  logs: LogEntry[];
  pairingLogs: PairingAuditEntry[];
  blockedKeys: Array<{ key: string; retryAfterSeconds: number; attempts: number }>;
}

export interface VipUser {
  number: string;
  name: string;
  tier: VipTier;
  token: string;
  addedBy: string;
  addedAt: string;
  pairingCount: number;
  lastPairedAt?: string;
  active: boolean;
}

export interface CommandItem {
  name: string;
  aliases: string[];
  category: CommandCategory;
  description: string;
  usage: string;
  ownerOnly: boolean;
  paidOnly?: boolean;
  vipOnly: boolean;
  groupOnly: boolean;
  cooldownSeconds?: number;
  delaySeconds?: number;
  deleteAfterSeconds?: number;
}

export type AntilinkMode = 'off' | 'delete' | 'warn' | 'kick';

export interface GroupConfig {
  groupId: string;
  antilink: boolean;
  antilinkMode?: AntilinkMode;
  antiScam?: boolean;
  antiStatusMention?: boolean;
  antiVirus?: boolean;
  antiAdd?: boolean;
  antiForward?: boolean;
  antiMedia?: boolean;
  antiSticker?: boolean;
  antiBot?: boolean;
  antiPayMsg?: boolean;
  antiAdmin?: boolean;
  antiAdminKick?: boolean;
  antiKickAll?: boolean;
  gcStatusRemove?: boolean;
  slowModeSeconds?: number;
  aiEnabled?: boolean;
  welcome: boolean;
  welcomeMessage?: string;
  goodbye: boolean;
  goodbyeMessage?: string;
}

export interface SourceFileEntry {
  path: string;
  content: string;
}

export type ReportActionType = 'ban' | 'unban';

export interface ReportTemplate {
  id: string;
  type: ReportActionType;
  title: string;
  body: string;
  enabled: boolean;
  createdAt: string;
}

export interface ReportSettingsView {
  banRepeatCount: number;
  unbanRepeatCount: number;
  blockOnBan: boolean;
  unblockOnUnban: boolean;
  sendSpamStanzaOnBan: boolean;
  echoReportsInChat: boolean;
  smtpEnabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  hasSmtpPass: boolean;
  supportRecipients: string;
}

export interface ReportExecutionLog {
  id: string;
  type: ReportActionType;
  targetNumber: string;
  targetJid: string;
  triggeredBy: string;
  templateCount: number;
  totalReportsFired: number;
  spamStanzasAccepted: number;
  spamStanzasAttempted: number;
  emailsSent: number;
  emailsAttempted: number;
  emailError?: string;
  blockActionStatus: string;
  appliedReports: Array<{ title: string; body: string }>;
  summary: string;
  timestamp: string;
}

export type LiveSessionState =
  | 'active'
  | 'connecting'
  | 'offline'
  | 'logged_out'
  | 'not_paired';

export interface LiveControlUserEntry {
  number: string;
  name: string;
  tier: VipTier | 'paired';
  sessionId: string | null;
  liveStatus: LiveSessionState;
  online: boolean;
  pairingCount: number;
  lastPairedAt?: string;
  chatCount: number;
  messageCount: number;
  lastActivityAt: number;
  canReconnect: boolean;
  canDisconnect: boolean;
}

export interface LiveControlOverview {
  counts: {
    totalUsers: number;
    pairedCount: number;
    notPairedCount: number;
    activeCount: number;
    inactiveCount: number;
    loggedOutCount: number;
    mainConnected: boolean;
    activeSubSessions: number;
  };
  users: LiveControlUserEntry[];
}

export interface LiveChatThreadItem {
  chatId: string;
  chatType: 'dm' | 'group';
  name: string;
  phone: string;
  lastMessage: string;
  lastSenderName: string;
  lastFromMe: boolean;
  lastTimestamp: number;
  messageCount: number;
  participantCount?: number;
  adminCount?: number;
  isAdmin?: boolean;
  isSuperAdmin?: boolean;
  announce?: boolean;
  restrict?: boolean;
}

export interface LiveChatMessageItem {
  id: string;
  chatId: string;
  senderJid: string;
  senderNumber: string;
  senderName: string;
  fromMe: boolean;
  text: string;
  mediaType:
    | 'text'
    | 'image'
    | 'video'
    | 'audio'
    | 'sticker'
    | 'document'
    | 'location'
    | 'contact'
    | 'poll'
    | 'payment'
    | 'other';
  mimetype?: string;
  fileName?: string;
  hasMedia?: boolean;
  ptt?: boolean;
  seconds?: number;
  locationLat?: number;
  locationLng?: number;
  locationName?: string;
  timestamp: number;
  key?: {
    remoteJid: string;
    id: string;
    fromMe: boolean;
    participant?: string;
  };
}

export interface LiveStatusItem {
  id: string;
  mediaType: 'image' | 'video' | 'audio' | 'text';
  caption?: string;
  textBody?: string;
  backgroundArgb?: number;
  mimetype?: string;
  ptt?: boolean;
  seconds?: number;
  senderPhone: string;
  senderJid: string;
  pushName: string;
  timestampMs: number;
  hasBuffer: boolean;
  sessionKeys: string[];
}

export interface LiveGroupParticipantItem {
  jid: string;
  lid?: string;
  phone: string;
  name: string;
  role: 'superadmin' | 'admin' | 'member';
  isSelf: boolean;
}

export interface LiveGroupDetailItem {
  id: string;
  subject: string;
  desc: string;
  owner: string;
  creation?: number;
  announce: boolean;
  restrict: boolean;
  isBotAdmin: boolean;
  isBotSuperAdmin: boolean;
  participantCount: number;
  adminCount: number;
  botConfig: GroupConfig;
  participants: LiveGroupParticipantItem[];
}

export interface PromoBroadcastSessionItem {
  sessionId: string;
  number: string;
  name: string;
  tier: VipTier | 'paired';
  isMain: boolean;
  liveStatus: LiveSessionState;
  online: boolean;
  lastPairedAt?: string;
}

export interface PromoBroadcastLogEntry {
  id: string;
  timestamp: string;
  sessionId: string;
  sessionPhone: string;
  sessionName: string;
  groupId?: string;
  groupName?: string;
  status: 'info' | 'sent' | 'failed';
  message: string;
}

export interface PromoBroadcastJobState {
  jobId: string;
  status: 'idle' | 'running' | 'completed' | 'failed';
  startedAt?: string;
  finishedAt?: string;
  description: string;
  linkUrl: string;
  currency: string;
  amount1000: number;
  totalSessions: number;
  processedSessions: number;
  totalOpenGroups: number;
  processedGroups: number;
  sentCount: number;
  failedCount: number;
  progressPercent: number;
  successRate: number;
  error?: string;
  logs: PromoBroadcastLogEntry[];
}

export interface PromoBroadcastResponse {
  ok: boolean;
  sessions: PromoBroadcastSessionItem[];
  activeCount: number;
  totalPairedCount: number;
  job: PromoBroadcastJobState;
}


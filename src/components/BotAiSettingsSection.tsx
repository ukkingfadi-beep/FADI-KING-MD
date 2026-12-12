import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Database,
  Eye,
  EyeOff,
  KeyRound,
  MessageSquareText,
  Mic,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  Users,
  Volume2,
} from 'lucide-react';
import type {
  AdminAiSettingsView,
  BotConfigView,
  GroupConfig,
  JarvisOutputMode,
  KeyConfigSource,
} from '../types/bot';

interface BotAiSettingsSectionProps {
  adminToken: string;
  config: BotConfigView | null;
  groups?: GroupConfig[];
  onRefresh: () => Promise<void>;
  onConfigSynced?: (cfg: Partial<BotConfigView>) => void;
}

const OUTPUT_MODE_OPTIONS: Array<{
  mode: JarvisOutputMode;
  title: string;
  subtitle: string;
  badge: string;
}> = [
  {
    mode: 'text_only',
    title: 'Enable Text Output Only',
    subtitle:
      'Replies with short, friendly casual Pakistani Urdu text. Voice synthesis is skipped.',
    badge: 'TEXT ONLY',
  },
  {
    mode: 'voice_only',
    title: 'Enable Voice Output Only',
    subtitle:
      'Sends short, natural female Pakistani Urdu WhatsApp voice notes (PTT) only. Text replies are blocked.',
    badge: 'VOICE ONLY',
  },
  {
    mode: 'both',
    title: 'Enable Both Text & Voice',
    subtitle:
      'Sends short, friendly Pakistani Urdu text replies together with a concise female WhatsApp voice note.',
    badge: 'TEXT + VOICE',
  },
];

function formatSourceLabel(source: KeyConfigSource): string {
  switch (source) {
    case 'database':
      return 'Admin DB Override (Persisted)';
    case 'env':
      return 'Server Environment (.env / Railway)';
    case 'default':
      return 'Built-in Default';
    default:
      return 'Not Configured';
  }
}

export function BotAiSettingsSection({
  adminToken,
  config,
  groups = [],
  onRefresh,
  onConfigSynced,
}: BotAiSettingsSectionProps) {
  const [settings, setSettings] = useState<AdminAiSettingsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingVoice, setTestingVoice] = useState(false);
  const [togglingMode, setTogglingMode] = useState<JarvisOutputMode | null>(null);
  const [togglingIb, setTogglingIb] = useState(false);
  const [togglingGroupId, setTogglingGroupId] = useState<string | null>(null);
  const [newGroupJid, setNewGroupJid] = useState('');

  const [geminiApiKey, setGeminiApiKey] = useState('');
  const [elevenLabsApiKey, setElevenLabsApiKey] = useState('');
  const [elevenLabsVoiceId, setElevenLabsVoiceId] = useState('');
  const [showGemini, setShowGemini] = useState(false);
  const [showElevenLabs, setShowElevenLabs] = useState(false);

  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const loadSettings = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/ai-settings', {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data.ok && data.aiSettings) {
        const next: AdminAiSettingsView = data.aiSettings;
        setSettings(next);
        setElevenLabsVoiceId(next.elevenLabsVoiceId || '');
      }
    } catch {
      // Ignore transient polling error
    } finally {
      setLoading(false);
    }
  }, [adminToken]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  // Keep enabled flags aligned if updated via WhatsApp commands (.ai on/off)
  useEffect(() => {
    if (!config) return;
    setSettings((prev) => {
      if (!prev) return prev;
      const nextMode = config.jarvisOutputMode ?? prev.jarvisOutputMode;
      const nextIb = config.ibAssistantEnabled ?? prev.ibAssistantEnabled;
      const nextAi = config.aiEnabled ?? prev.aiEnabled;
      if (
        nextMode === prev.jarvisOutputMode &&
        nextIb === prev.ibAssistantEnabled &&
        nextAi === prev.aiEnabled
      ) {
        return prev;
      }
      return {
        ...prev,
        jarvisOutputMode: nextMode,
        ibAssistantEnabled: nextIb,
        aiEnabled: nextAi,
      };
    });
  }, [config]);

  async function applySettingsPayload(
    payload: Record<string, unknown>,
    successMessage: string
  ): Promise<boolean> {
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/ai-settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setFeedback({
          type: 'err',
          text: data.error || 'Failed to save assistant configuration.',
        });
        return false;
      }

      if (data.aiSettings) {
        const next: AdminAiSettingsView = data.aiSettings;
        setSettings(next);
        setElevenLabsVoiceId(next.elevenLabsVoiceId || '');
      }
      if (data.config && onConfigSynced) {
        onConfigSynced(data.config);
      }

      const persistenceNote = data.mongoPersisted
        ? ' Saved permanently to MongoDB.'
        : data.mongoConfigured === false
          ? ' Saved to local SQLite (configure MONGODB_URI for cloud persistence across redeploys).'
          : '';
      const railwayNote = data.railwaySynced ? ' Synced with Railway variables.' : '';
      setFeedback({
        type: 'ok',
        text: `${successMessage}${persistenceNote}${railwayNote}`,
      });
      await onRefresh();
      return true;
    } catch {
      setFeedback({
        type: 'err',
        text: 'Network error while saving assistant configuration.',
      });
      return false;
    }
  }

  async function handleSaveAndApply(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const payload: Record<string, unknown> = {
        jarvisOutputMode: settings?.jarvisOutputMode || config?.jarvisOutputMode || 'both',
        ibAssistantEnabled:
          settings?.ibAssistantEnabled ?? Boolean(config?.ibAssistantEnabled),
      };

      if (geminiApiKey.trim()) {
        payload.geminiApiKey = geminiApiKey.trim();
      }
      if (elevenLabsApiKey.trim()) {
        payload.elevenLabsApiKey = elevenLabsApiKey.trim();
      }
      if (elevenLabsVoiceId.trim()) {
        payload.elevenLabsVoiceId = elevenLabsVoiceId.trim();
      }

      const ok = await applySettingsPayload(
        payload,
        'API keys, Voice ID & Fadi King Digital Assistant settings saved and applied immediately.'
      );
      if (ok) {
        setGeminiApiKey('');
        setElevenLabsApiKey('');
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleTestVoiceId() {
    setTestingVoice(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/ai-settings/test-voice', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          elevenLabsVoiceId: elevenLabsVoiceId.trim() || settings?.elevenLabsVoiceId,
        }),
      });
      const data = await res.json();
      if (data.aiSettings) {
        setSettings(data.aiSettings);
      }
      if (data.diagnostic?.status === 'ok') {
        setFeedback({ type: 'ok', text: data.diagnostic.message });
      } else {
        setFeedback({
          type: 'err',
          text: data.diagnostic?.message || data.error || 'Voice ID check failed.',
        });
      }
    } catch {
      setFeedback({ type: 'err', text: 'Network error while verifying ElevenLabs Voice ID.' });
    } finally {
      setTestingVoice(false);
    }
  }

  async function handleClearOverride(
    field: 'clearGeminiApiKey' | 'clearElevenLabsApiKey' | 'clearElevenLabsVoiceId',
    label: string
  ) {
    setSaving(true);
    try {
      await applySettingsPayload(
        { [field]: true },
        `Cleared saved Admin DB override for ${label}.`
      );
    } finally {
      setSaving(false);
    }
  }

  async function handleSelectOutputMode(mode: JarvisOutputMode) {
    setTogglingMode(mode);
    try {
      const modeTitle =
        OUTPUT_MODE_OPTIONS.find((item) => item.mode === mode)?.title || mode;
      await applySettingsPayload(
        { jarvisOutputMode: mode },
        `Output mode switched to "${modeTitle}" and saved persistently.`
      );
    } finally {
      setTogglingMode(null);
    }
  }

  async function handleToggleIbScope(nextValue: boolean) {
    setTogglingIb(true);
    try {
      await applySettingsPayload(
        { ibAssistantEnabled: nextValue },
        `Private IB Assistant turned ${nextValue ? 'ON (responds to all users in IB)' : 'OFF (silently drops IB chats)'}.`
      );
    } finally {
      setTogglingIb(false);
    }
  }

  async function handleToggleGroupActivation(groupId: string, nextValue: boolean) {
    const cleanId = groupId.trim();
    if (!cleanId) return;
    setTogglingGroupId(cleanId);
    setFeedback(null);
    try {
      const res = await fetch(`/api/groups/${encodeURIComponent(cleanId)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ aiEnabled: nextValue }),
      });
      if (!res.ok) {
        setFeedback({ type: 'err', text: `Failed to update group ${cleanId}.` });
        return;
      }
      setFeedback({
        type: 'ok',
        text: `Group ${cleanId} assistant turned ${nextValue ? 'ON' : 'OFF'} (other groups remain untouched).`,
      });
      await Promise.all([loadSettings(), onRefresh()]);
    } catch {
      setFeedback({ type: 'err', text: 'Network error while updating group activation.' });
    } finally {
      setTogglingGroupId(null);
    }
  }

  async function handleActivateCustomGroup() {
    const raw = newGroupJid.trim();
    if (!raw) return;
    const normalized = raw.includes('@') ? raw : `${raw}@g.us`;
    await handleToggleGroupActivation(normalized, true);
    setNewGroupJid('');
  }

  const activeMode: JarvisOutputMode =
    settings?.jarvisOutputMode || config?.jarvisOutputMode || 'both';
  const ibActive = settings?.ibAssistantEnabled ?? Boolean(config?.ibAssistantEnabled);

  const mergedGroupActivations = (() => {
    const map = new Map<string, boolean>();
    for (const g of groups) {
      map.set(g.groupId, Boolean(g.aiEnabled));
    }
    for (const g of settings?.groupActivations || []) {
      map.set(g.groupId, Boolean(g.aiEnabled));
    }
    return Array.from(map.entries()).map(([groupId, aiEnabled]) => ({
      groupId,
      aiEnabled,
    }));
  })();

  return (
    <section className="glass-surface rounded-2xl p-6 space-y-6">
      {/* Header + Persistent Storage Status */}
      <div className="flex flex-wrap items-start justify-between gap-4 pb-5 border-b border-white/[0.07]">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#8B5CF6]/15 border border-[#8B5CF6]/35 flex items-center justify-center shrink-0">
            <Sparkles className="w-5 h-5 text-[#C4B5FD]" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-white">
              Fadi King Digital Assistant &amp; AI Settings
            </h2>
            <p className="text-xs text-[#9E97C2] mt-0.5 max-w-2xl">
              Manage <span className="font-mono text-[#D5D0ED]">GEMINI_API_KEY</span>,{' '}
              <span className="font-mono text-[#D5D0ED]">ELEVENLABS_API_KEY</span>,{' '}
              <span className="font-mono text-[#D5D0ED]">ELEVENLABS_VOICE_ID</span>, strict
              text/voice output modes, and chat/group activation scope directly from the Admin
              Panel.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
          <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.05] border border-white/[0.09] text-[#D5D0ED]">
            <Database className="w-3.5 h-3.5 text-[#A78BFA]" />
            <span>
              Storage: {settings?.mongoReady ? 'MongoDB + SQLite' : settings?.dbEngine || 'sqlite'}
              {settings?.persistentVolumeMounted ? ' · Persistent Vol' : ''}
            </span>
          </span>
          <button
            type="button"
            onClick={() => void loadSettings()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.09] text-[#C4BFE0] hover:text-white transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Identity, Language & Audio-to-Audio Behavior Summary */}
      <div className="rounded-xl bg-[#0A0714]/85 border border-emerald-500/25 p-4 flex flex-wrap items-start justify-between gap-4">
        <div className="flex items-start gap-3">
          <ShieldCheck className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="text-xs font-semibold text-white">
              Official Fadi King Persona · Audio-to-Audio Voice Notes · Ultra-Short Casual Urdu
            </div>
            <p className="text-[11px] text-[#B8B2D8] leading-relaxed max-w-3xl">
              Listens to incoming WhatsApp voice notes, replies naturally in the same language as a
              PTT female voice note using your configured Voice ID, keeps text chats brief in
              Pakistani Urdu without repetitive ads, and generates DPs/logos on request.
            </p>
          </div>
        </div>
        <span className="text-[10px] font-mono px-2.5 py-1 rounded-md bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 shrink-0">
          MONGODB-FIRST KEYS
        </span>
      </div>

      {/* Output Mode Controls (Strict Mutually-Exclusive Toggles) */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-white">Output Mode Controls</h3>
            <p className="text-xs text-[#9E97C2]">
              Strictly enforced in message handling to prevent double-processing or unwanted text fallbacks.
            </p>
          </div>
          <span className="text-[11px] font-mono px-2.5 py-1 rounded-lg bg-[#8B5CF6]/15 border border-[#8B5CF6]/35 text-[#DDD6FE]">
            Active Mode: {OUTPUT_MODE_OPTIONS.find((m) => m.mode === activeMode)?.badge || 'TEXT + VOICE'}
          </span>
        </div>

        <div
          role="radiogroup"
          aria-label="Assistant Output Mode"
          className="grid grid-cols-1 md:grid-cols-3 gap-3"
        >
          {OUTPUT_MODE_OPTIONS.map((opt) => {
            const isSelected = activeMode === opt.mode;
            const isBusy = togglingMode === opt.mode;
            const Icon =
              opt.mode === 'text_only'
                ? MessageSquareText
                : opt.mode === 'voice_only'
                  ? Mic
                  : Volume2;

            return (
              <button
                key={opt.mode}
                type="button"
                role="radio"
                aria-checked={isSelected}
                aria-pressed={isSelected}
                disabled={Boolean(togglingMode) || saving}
                onClick={() => void handleSelectOutputMode(opt.mode)}
                className={`text-left rounded-xl p-4 border transition-all cursor-pointer disabled:opacity-60 ${
                  isSelected
                    ? 'bg-gradient-to-br from-[#8B5CF6]/25 to-[#7C3AED]/15 border-[#A78BFA]/70 shadow-[0_0_24px_-8px_rgba(139,92,246,0.55)]'
                    : 'bg-[#0A0714]/85 border-white/[0.08] hover:border-white/[0.2] hover:bg-white/[0.04]'
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-2">
                  <div className="flex items-center gap-2">
                    <div
                      className={`w-8 h-8 rounded-lg flex items-center justify-center ${
                        isSelected
                          ? 'bg-[#8B5CF6] text-white'
                          : 'bg-white/[0.06] text-[#9E97C2]'
                      }`}
                    >
                      <Icon className="w-4 h-4" />
                    </div>
                    <span className="text-[11px] font-mono font-semibold tracking-wide text-[#C4B5FD]">
                      {opt.badge}
                    </span>
                  </div>
                  <span
                    className={`px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold ${
                      isSelected
                        ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/35'
                        : 'bg-white/[0.05] text-[#8B84AD]'
                    }`}
                  >
                    {isBusy ? 'SAVING...' : isSelected ? 'ACTIVE' : 'OFF'}
                  </span>
                </div>
                <div className="text-sm font-semibold text-white">{opt.title}</div>
                <p className="text-xs text-[#9E97C2] mt-1 leading-relaxed">{opt.subtitle}</p>
              </button>
            );
          })}
        </div>

        {/* Strict Chat Activation & Scope Control */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2">
          {/* Private IB Scope Toggle */}
          <div className="rounded-xl bg-[#0A0714]/80 border border-white/[0.08] p-4 flex flex-col justify-between gap-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5 min-w-0">
                <Bot className="w-4 h-4 text-[#A78BFA] shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="text-xs font-semibold text-white">
                    Private IB Activation (All Direct Messages)
                  </div>
                  <p className="text-[11px] text-[#9E97C2] mt-0.5 leading-relaxed">
                    When turned ON, responds to all users in Private IB. When OFF, all IB chats are
                    silently ignored. Unactivated groups never reply regardless of IB state.
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-pressed={ibActive}
                disabled={togglingIb || saving}
                onClick={() => void handleToggleIbScope(!ibActive)}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                  ibActive
                    ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                    : 'bg-white/[0.07] hover:bg-white/[0.12] text-[#C4BFE0]'
                }`}
              >
                {togglingIb ? 'Updating...' : ibActive ? 'IB Active (ON)' : 'IB Silent (OFF)'}
              </button>
            </div>
            <div className="text-[11px] text-[#8B84AD] font-mono">
              WhatsApp Owner Toggle: .ai on / .ai off inside IB
            </div>
          </div>

          {/* Group-by-Group Activation Controls */}
          <div className="rounded-xl bg-[#0A0714]/80 border border-white/[0.08] p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Users className="w-4 h-4 text-[#A78BFA] shrink-0" />
                <span className="text-xs font-semibold text-white">
                  Group-by-Group Activation (Strict Scope)
                </span>
              </div>
              <span className="text-[10px] font-mono text-[#9E97C2]">
                {mergedGroupActivations.filter((g) => g.aiEnabled).length} Active
              </span>
            </div>

            <div className="flex items-center gap-2">
              <input
                type="text"
                value={newGroupJid}
                onChange={(e) => setNewGroupJid(e.target.value)}
                placeholder="Activate Group JID (e.g. 120363...@g.us)"
                className="flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-[#06040E] border border-white/[0.1] text-xs font-mono text-white placeholder:text-[#5F5882] focus:outline-none focus:border-[#8B5CF6]"
              />
              <button
                type="button"
                disabled={!newGroupJid.trim() || Boolean(togglingGroupId)}
                onClick={() => void handleActivateCustomGroup()}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-[#8B5CF6] hover:bg-[#7C3AED] text-xs font-semibold text-white whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Activate</span>
              </button>
            </div>

            {mergedGroupActivations.length === 0 ? (
              <p className="text-[11px] text-[#8B84AD]">
                No groups registered yet. Send <span className="font-mono text-[#D5D0ED]">.ai on</span>{' '}
                inside a specific WhatsApp group or paste its JID above.
              </p>
            ) : (
              <div className="max-h-32 overflow-y-auto space-y-1.5 pr-1">
                {mergedGroupActivations.map((g) => (
                  <div
                    key={g.groupId}
                    className="flex items-center justify-between gap-2 rounded-lg bg-[#06040E]/90 border border-white/[0.06] px-2.5 py-1.5"
                  >
                    <span className="text-[11px] font-mono text-[#D5D0ED] truncate">
                      {g.groupId}
                    </span>
                    <button
                      type="button"
                      disabled={togglingGroupId === g.groupId}
                      onClick={() => void handleToggleGroupActivation(g.groupId, !g.aiEnabled)}
                      className={`px-2.5 py-1 rounded-md text-[10px] font-semibold whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 ${
                        g.aiEnabled
                          ? 'bg-emerald-600/80 hover:bg-emerald-500 text-white'
                          : 'bg-white/[0.07] hover:bg-white/[0.12] text-[#9E97C2]'
                      }`}
                    >
                      {togglingGroupId === g.groupId
                        ? '...'
                        : g.aiEnabled
                          ? 'Active (ON)'
                          : 'Ignored (OFF)'}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* API Key & Voice ID Management Form */}
      <form
        onSubmit={handleSaveAndApply}
        className="space-y-4 pt-4 border-t border-white/[0.07]"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <KeyRound className="w-4 h-4 text-[#A78BFA]" />
            <h3 className="text-sm font-semibold text-white">
              API Key &amp; Voice ID Management
            </h3>
          </div>
          <span className="text-[11px] text-[#9E97C2]">
            Leave a secret key field blank to keep its existing stored value.
          </span>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          {/* GEMINI_API_KEY */}
          <div className="rounded-xl bg-[#0A0714]/80 border border-white/[0.08] p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="admin-gemini-api-key"
                className="text-xs font-mono font-semibold text-[#DDD6FE]"
              >
                GEMINI_API_KEY
              </label>
              <span
                className={`text-[10px] font-mono px-2 py-0.5 rounded-md ${
                  settings?.geminiConfigured
                    ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                    : 'bg-rose-500/15 text-rose-300 border border-rose-500/30'
                }`}
              >
                {settings?.geminiConfigured
                  ? `ACTIVE (${settings.geminiPreview || 'configured'})`
                  : 'MISSING'}
              </span>
            </div>

            <div className="relative">
              <input
                id="admin-gemini-api-key"
                type={showGemini ? 'text' : 'password'}
                autoComplete="off"
                value={geminiApiKey}
                onChange={(e) => setGeminiApiKey(e.target.value)}
                placeholder={
                  settings?.geminiConfigured
                    ? 'Enter new Gemini key to replace...'
                    : 'Paste AIza... Gemini API key'
                }
                className="w-full pr-10 pl-3.5 py-2.5 rounded-xl bg-[#06040E] border border-white/[0.1] text-xs font-mono text-white placeholder:text-[#5F5882] focus:outline-none focus:border-[#8B5CF6]"
              />
              <button
                type="button"
                onClick={() => setShowGemini((v) => !v)}
                aria-label={showGemini ? 'Hide Gemini API Key' : 'Show Gemini API Key'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#9E97C2] hover:text-white cursor-pointer"
              >
                {showGemini ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] text-[#8B84AD]">
              <span>{formatSourceLabel(settings?.geminiSource || 'none')}</span>
              {settings?.geminiSource === 'database' && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleClearOverride('clearGeminiApiKey', 'GEMINI_API_KEY')}
                  className="inline-flex items-center gap-1 text-amber-300 hover:text-amber-200 cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}
            </div>
          </div>

          {/* ELEVENLABS_API_KEY */}
          <div className="rounded-xl bg-[#0A0714]/80 border border-white/[0.08] p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="admin-elevenlabs-api-key"
                className="text-xs font-mono font-semibold text-[#DDD6FE]"
              >
                ELEVENLABS_API_KEY
              </label>
              <span
                className={`text-[10px] font-mono px-2 py-0.5 rounded-md ${
                  settings?.elevenLabsConfigured
                    ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                    : 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                }`}
              >
                {settings?.elevenLabsConfigured
                  ? `ACTIVE (${settings.elevenLabsPreview || 'configured'})`
                  : 'MISSING'}
              </span>
            </div>

            <div className="relative">
              <input
                id="admin-elevenlabs-api-key"
                type={showElevenLabs ? 'text' : 'password'}
                autoComplete="off"
                value={elevenLabsApiKey}
                onChange={(e) => setElevenLabsApiKey(e.target.value)}
                placeholder={
                  settings?.elevenLabsConfigured
                    ? 'Enter new ElevenLabs key to replace...'
                    : 'Paste sk_... ElevenLabs API key'
                }
                className="w-full pr-10 pl-3.5 py-2.5 rounded-xl bg-[#06040E] border border-white/[0.1] text-xs font-mono text-white placeholder:text-[#5F5882] focus:outline-none focus:border-[#8B5CF6]"
              />
              <button
                type="button"
                onClick={() => setShowElevenLabs((v) => !v)}
                aria-label={
                  showElevenLabs ? 'Hide ElevenLabs API Key' : 'Show ElevenLabs API Key'
                }
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#9E97C2] hover:text-white cursor-pointer"
              >
                {showElevenLabs ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] text-[#8B84AD]">
              <span>{formatSourceLabel(settings?.elevenLabsSource || 'none')}</span>
              {settings?.elevenLabsSource === 'database' && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    void handleClearOverride('clearElevenLabsApiKey', 'ELEVENLABS_API_KEY')
                  }
                  className="inline-flex items-center gap-1 text-amber-300 hover:text-amber-200 cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}
            </div>
          </div>

          {/* ELEVENLABS_VOICE_ID */}
          <div className="rounded-xl bg-[#0A0714]/80 border border-white/[0.08] p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="admin-elevenlabs-voice-id"
                className="text-xs font-mono font-semibold text-[#DDD6FE]"
              >
                ELEVENLABS_VOICE_ID
              </label>
              <span
                className={`text-[10px] font-mono px-2 py-0.5 rounded-md ${
                  settings?.voiceDiagnostic?.status === 'ok'
                    ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                    : settings?.voiceDiagnostic &&
                        settings.voiceDiagnostic.status !== 'untested'
                      ? 'bg-amber-500/15 text-amber-300 border border-amber-500/30'
                      : 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                }`}
              >
                {settings?.voiceDiagnostic?.status === 'ok'
                  ? 'VERIFIED'
                  : settings?.voiceDiagnostic?.status === 'paid_plan_required'
                    ? 'PLAN BLOCKED (402)'
                    : settings?.voiceDiagnostic &&
                        settings.voiceDiagnostic.status !== 'untested'
                      ? settings.voiceDiagnostic.status.toUpperCase()
                      : 'CONFIGURED'}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <input
                id="admin-elevenlabs-voice-id"
                type="text"
                value={elevenLabsVoiceId}
                onChange={(e) => setElevenLabsVoiceId(e.target.value)}
                placeholder="hO2yZ8lxM3axUxL8OeKX"
                className="flex-1 min-w-0 px-3.5 py-2.5 rounded-xl bg-[#06040E] border border-white/[0.1] text-xs font-mono text-white placeholder:text-[#5F5882] focus:outline-none focus:border-[#8B5CF6]"
              />
              <button
                type="button"
                disabled={testingVoice || saving}
                onClick={() => void handleTestVoiceId()}
                className="px-3 py-2.5 rounded-xl bg-white/[0.07] hover:bg-white/[0.13] border border-white/[0.1] text-[11px] font-semibold text-[#DDD6FE] whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                {testingVoice ? 'Testing...' : 'Test ID'}
              </button>
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] text-[#8B84AD]">
              <span>{formatSourceLabel(settings?.voiceIdSource || 'default')}</span>
              {settings?.voiceIdSource === 'database' && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    void handleClearOverride('clearElevenLabsVoiceId', 'ELEVENLABS_VOICE_ID')
                  }
                  className="inline-flex items-center gap-1 text-amber-300 hover:text-amber-200 cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              )}
            </div>
          </div>
        </div>

        {settings?.voiceDiagnostic &&
          settings.voiceDiagnostic.status !== 'untested' &&
          settings.voiceDiagnostic.status !== 'ok' && (
            <div className="flex items-start gap-2.5 text-xs rounded-xl px-3.5 py-3 border text-amber-200 bg-amber-500/10 border-amber-500/30">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-300" />
              <div className="space-y-0.5">
                <div className="font-semibold">
                  ElevenLabs Voice Notice ({settings.voiceDiagnostic.requestedVoiceId})
                </div>
                <p className="text-[11px] text-amber-100/90 leading-relaxed">
                  {settings.voiceDiagnostic.message}
                </p>
              </div>
            </div>
          )}

        <div className="flex flex-wrap items-center justify-between gap-4 pt-2">
          <div className="text-[11px] text-[#9E97C2]">
            {settings?.updatedAt ? (
              <span>
                Last saved:{' '}
                <span className="font-mono text-[#D5D0ED]">
                  {new Date(settings.updatedAt).toLocaleString()}
                </span>
              </span>
            ) : (
              <span>Persists across server restarts and Railway redeploys automatically.</span>
            )}
            {settings?.railwayApiConfigured && (
              <span className="ml-2 text-emerald-300">· Railway Variable Sync Enabled</span>
            )}
          </div>

          <button
            type="submit"
            disabled={saving || Boolean(togglingMode) || togglingIb}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-[#8B5CF6] to-[#7C3AED] hover:from-[#9D74F7] hover:to-[#8B5CF6] text-sm font-semibold text-white transition-all whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <Save className="w-4 h-4" />
            <span>{saving ? 'Applying...' : 'Save & Apply'}</span>
          </button>
        </div>

        {feedback && (
          <div
            className={`flex items-center gap-2 text-xs rounded-xl px-3.5 py-2.5 border ${
              feedback.type === 'ok'
                ? 'text-emerald-300 bg-emerald-500/10 border-emerald-500/25'
                : 'text-rose-300 bg-rose-500/10 border-rose-500/25'
            }`}
          >
            {feedback.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            )}
            <span>{feedback.text}</span>
          </div>
        )}
      </form>
    </section>
  );
}

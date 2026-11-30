import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Link2,
  Lock,
  Radio,
  RefreshCw,
  Send,
  Users,
  XCircle,
} from 'lucide-react';
import type {
  PromoBroadcastJobState,
  PromoBroadcastResponse,
  PromoBroadcastSessionItem,
} from '../types/bot';

interface PromoBroadcastPanelProps {
  adminToken: string;
  defaultLinkUrl?: string;
}

const INITIAL_JOB: PromoBroadcastJobState = {
  jobId: '',
  status: 'idle',
  description: '',
  linkUrl: '',
  currency: 'USD',
  amount1000: 375_000,
  totalSessions: 0,
  processedSessions: 0,
  totalOpenGroups: 0,
  processedGroups: 0,
  sentCount: 0,
  failedCount: 0,
  progressPercent: 0,
  successRate: 0,
  logs: [],
};

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return '--:--:--';
  }
}

export function PromoBroadcastPanel({ adminToken, defaultLinkUrl }: PromoBroadcastPanelProps) {
  const [sessions, setSessions] = useState<PromoBroadcastSessionItem[]>([]);
  const [activeCount, setActiveCount] = useState(0);
  const [totalPairedCount, setTotalPairedCount] = useState(0);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [job, setJob] = useState<PromoBroadcastJobState>(INITIAL_JOB);

  const [description, setDescription] = useState('');
  const [linkUrl, setLinkUrl] = useState(defaultLinkUrl || '');
  const [currency, setCurrency] = useState('USD');
  const [amount, setAmount] = useState('375');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const fetchPromoState = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/promo-broadcast', {
        headers: { Authorization: `Bearer ${adminToken}` },
        cache: 'no-store',
      });
      if (!res.ok) return;
      const data = (await res.json()) as PromoBroadcastResponse;
      if (data.ok) {
        setSessions(data.sessions || []);
        setActiveCount(data.activeCount || 0);
        setTotalPairedCount(data.totalPairedCount || 0);
        if (data.job) setJob(data.job);
      }
    } catch {
      // Ignore transient polling error
    } finally {
      setLoadingSessions(false);
    }
  }, [adminToken]);

  useEffect(() => {
    void fetchPromoState();
  }, [fetchPromoState]);

  useEffect(() => {
    if (!linkUrl && defaultLinkUrl) {
      setLinkUrl(defaultLinkUrl);
    }
  }, [defaultLinkUrl, linkUrl]);

  useEffect(() => {
    if (job.status !== 'running') return;
    const timer = window.setInterval(() => {
      void fetchPromoState();
    }, 1000);
    return () => window.clearInterval(timer);
  }, [job.status, fetchPromoState]);

  async function handleStartBroadcast(e: FormEvent) {
    e.preventDefault();
    setErrorMsg(null);
    if (!description.trim() && !linkUrl.trim()) {
      setErrorMsg('Enter a promotional description or board link before broadcasting.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch('/api/admin/promo-broadcast', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({
          description: description.trim(),
          linkUrl: linkUrl.trim(),
          currency,
          amount: Number(amount) || 375,
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        error?: string;
        job?: PromoBroadcastJobState;
      };
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error || 'Unable to start promotional broadcast.');
        return;
      }
      if (data.job) setJob(data.job);
      void fetchPromoState();
    } catch {
      setErrorMsg('Network error while starting promotional broadcast.');
    } finally {
      setSubmitting(false);
    }
  }

  const isRunning = job.status === 'running';

  return (
    <section className="glass-surface rounded-2xl p-6 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-white/[0.07]">
        <div className="flex items-start gap-3">
          <Radio className="w-5 h-5 text-[#A78BFA] shrink-0 mt-0.5" />
          <div>
            <h3 className="text-base font-semibold text-white">
              Automated Promotional Broadcast
            </h3>
            <p className="text-xs text-[#9E97C2] mt-0.5">
              Send an encrypted PayMsg description &amp; board link across every active paired session&apos;s open groups with automatic anti-delete repost lock.
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void fetchPromoState()}
          disabled={loadingSessions}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] text-xs font-medium text-[#E5E2F5] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingSessions ? 'animate-spin' : ''}`} />
          Refresh Sessions
        </button>
      </div>

      {/* 1. Active Sessions Aggregator */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-medium text-[#D5D0ED]">
            <Users className="w-4 h-4 text-[#A78BFA]" />
            <span>Active Paired Sessions</span>
          </div>
          <div className="text-xs font-mono tabular-nums text-[#9E97C2]">
            <span>Online: {activeCount}</span>
            <span aria-hidden="true" className="mx-2">·</span>
            <span>Total Paired: {totalPairedCount}</span>
          </div>
        </div>

        {loadingSessions ? (
          <div className="py-6 text-center text-xs text-[#8D85B2]">
            Loading active paired sessions...
          </div>
        ) : sessions.length === 0 ? (
          <div className="py-6 px-4 rounded-xl bg-white/[0.02] border border-white/[0.06] text-xs text-[#9E97C2]">
            No paired WhatsApp sessions found yet. Connect the main bot or pair VIP users first.
          </div>
        ) : (
          <div className="max-h-52 overflow-y-auto border border-white/[0.07] rounded-xl divide-y divide-white/[0.06]">
            {sessions.map((s) => (
              <div
                key={`${s.sessionId}-${s.number}`}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs hover:bg-white/[0.02] transition-colors"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span className="font-medium text-white truncate max-w-[180px]">{s.name}</span>
                  <span aria-hidden="true" className="text-[#5F5882]">·</span>
                  <span className="font-mono tabular-nums text-[#C4BFE0]">+{s.number}</span>
                  <span aria-hidden="true" className="text-[#5F5882]">·</span>
                  <span className="text-[#9E97C2]">
                    {s.isMain ? 'Main Bot' : 'Paired User'}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 font-mono tabular-nums shrink-0">
                  {s.online ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                      <span className="text-emerald-300">Online</span>
                    </>
                  ) : (
                    <>
                      <AlertCircle className="w-3.5 h-3.5 text-[#8D85B2]" />
                      <span className="text-[#8D85B2] capitalize">{s.liveStatus.replace('_', ' ')}</span>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. Broadcast Interface */}
      <form
        onSubmit={handleStartBroadcast}
        className="pt-5 border-t border-white/[0.07] space-y-4"
      >
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          <div className="lg:col-span-7 space-y-1.5">
            <label className="block text-xs font-medium text-[#C4BFE0]">
              Promotional Description
            </label>
            <textarea
              rows={4}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Write your promotional description or announcement to attach inside the encrypted PayMsg..."
              className="w-full px-3.5 py-2.5 rounded-xl bg-[#0A0714] border border-white/[0.1] text-sm text-white placeholder:text-[#5F5882] focus:outline-none focus:border-[#8B5CF6]"
            />
          </div>

          <div className="lg:col-span-5 space-y-3">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-medium text-[#C4BFE0]">
                  Promotional / Board Link
                </label>
                {defaultLinkUrl && (
                  <button
                    type="button"
                    onClick={() => setLinkUrl(defaultLinkUrl)}
                    className="text-[11px] font-medium text-[#A78BFA] hover:text-white transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    Use Current Bot Link
                  </button>
                )}
              </div>
              <div className="relative">
                <Link2 className="w-4 h-4 text-[#7C73A8] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={linkUrl}
                  onChange={(e) => setLinkUrl(e.target.value)}
                  placeholder="https://your-board-or-promo-link.com"
                  className="w-full pl-9 pr-3.5 py-2.5 rounded-xl bg-[#0A0714] border border-white/[0.1] text-sm text-white placeholder:text-[#5F5882] focus:outline-none focus:border-[#8B5CF6]"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="block text-xs text-[#9E97C2]">PayMsg Currency</span>
                <select
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-[#0A0714] border border-white/[0.1] text-xs font-mono text-white focus:outline-none focus:border-[#8B5CF6]"
                >
                  <option value="USD">USD</option>
                  <option value="PKR">PKR</option>
                  <option value="INR">INR</option>
                  <option value="EUR">EUR</option>
                  <option value="AED">AED</option>
                </select>
              </label>
              <label className="space-y-1">
                <span className="block text-xs text-[#9E97C2]">Display Amount</span>
                <input
                  type="number"
                  min={1}
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-[#0A0714] border border-white/[0.1] text-xs font-mono tabular-nums text-white focus:outline-none focus:border-[#8B5CF6]"
                />
              </label>
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex items-center gap-2 text-xs text-[#9E97C2]">
            <Lock className="w-3.5 h-3.5 text-[#A78BFA] shrink-0" />
            <span>
              Delivered as encrypted <span className="font-mono text-white">requestPaymentMessage</span> to all open GCs; auto-reposted if deleted by admins or bots.
            </span>
          </div>

          <button
            type="submit"
            disabled={submitting || isRunning || activeCount === 0}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-[#8B5CF6] to-[#7C3AED] hover:from-[#9D74F7] hover:to-[#8B5CF6] text-sm font-semibold text-white transition-all whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Send className="w-4 h-4" />
            {isRunning ? `Broadcasting (${job.progressPercent}%)` : submitting ? 'Starting...' : 'Broadcast'}
          </button>
        </div>

        {errorMsg && (
          <div className="flex items-center gap-2 text-xs text-rose-300 bg-rose-500/10 border border-rose-500/25 rounded-xl px-3.5 py-2.5">
            <XCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
      </form>

      {/* 3. Execution Feedback & Success Rate Log */}
      {(job.status !== 'idle' || job.logs.length > 0) && (
        <div className="pt-5 border-t border-white/[0.07] space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium text-white">
              <span>Broadcast Execution Status:</span>
              <span
                className={
                  job.status === 'completed'
                    ? 'text-emerald-300'
                    : job.status === 'failed'
                      ? 'text-rose-300'
                      : 'text-[#A78BFA]'
                }
              >
                {job.status === 'running'
                  ? 'In Progress'
                  : job.status === 'completed'
                    ? 'Completed'
                    : job.status === 'failed'
                      ? 'Failed'
                      : 'Idle'}
              </span>
            </div>

            <span className="text-xs font-mono tabular-nums text-[#9E97C2]">
              Progress: {job.progressPercent}% · Success Rate: {job.successRate}%
            </span>
          </div>

          <progress
            value={job.progressPercent}
            max={100}
            aria-label="Promotional broadcast progress"
            className={`w-full h-2 rounded-full overflow-hidden bg-white/[0.07] [&::-webkit-progress-bar]:bg-white/[0.07] [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:transition-all [&::-moz-progress-bar]:rounded-full ${
              job.status === 'failed'
                ? '[&::-webkit-progress-value]:bg-rose-500 [&::-moz-progress-bar]:bg-rose-500'
                : '[&::-webkit-progress-value]:bg-[#8B5CF6] [&::-moz-progress-bar]:bg-[#8B5CF6]'
            }`}
          />

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 py-3 border-y border-white/[0.06] text-xs">
            <div>
              <div className="text-[#8D85B2]">Paired Sessions</div>
              <div className="text-base font-semibold font-mono tabular-nums text-white mt-0.5">
                {job.processedSessions}/{job.totalSessions}
              </div>
            </div>
            <div>
              <div className="text-[#8D85B2]">Target Open GCs</div>
              <div className="text-base font-semibold font-mono tabular-nums text-white mt-0.5">
                {job.totalOpenGroups}
              </div>
            </div>
            <div>
              <div className="text-[#8D85B2]">Sent / Failed</div>
              <div className="text-base font-semibold font-mono tabular-nums text-white mt-0.5">
                <span className="text-emerald-300">{job.sentCount}</span>
                <span className="text-[#5F5882] mx-1">/</span>
                <span className={job.failedCount > 0 ? 'text-rose-300' : 'text-[#9E97C2]'}>
                  {job.failedCount}
                </span>
              </div>
            </div>
            <div>
              <div className="text-[#8D85B2]">Success Rate</div>
              <div className="text-base font-semibold font-mono tabular-nums text-white mt-0.5">
                {job.successRate}%
              </div>
            </div>
          </div>

          <div className="max-h-56 overflow-y-auto border border-white/[0.07] rounded-xl divide-y divide-white/[0.06]">
            {job.logs.map((entry) => (
              <div
                key={entry.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs"
              >
                <div className="flex items-center gap-2 min-w-0">
                  {entry.status === 'sent' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  ) : entry.status === 'failed' ? (
                    <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                  ) : (
                    <Radio className="w-3.5 h-3.5 text-[#A78BFA] shrink-0" />
                  )}
                  <span className="font-mono tabular-nums text-[#8D85B2] shrink-0">
                    {formatTime(entry.timestamp)}
                  </span>
                  <span className="text-[#C4BFE0] shrink-0">
                    {entry.sessionPhone !== '-' ? `+${entry.sessionPhone}` : entry.sessionName}
                  </span>
                  <span aria-hidden="true" className="text-[#5F5882]">·</span>
                  <span className="text-[#E5E2F5] truncate">{entry.message}</span>
                </div>
                <span
                  className={`font-mono text-[11px] uppercase shrink-0 ${
                    entry.status === 'sent'
                      ? 'text-emerald-300'
                      : entry.status === 'failed'
                        ? 'text-rose-300'
                        : 'text-[#A78BFA]'
                  }`}
                >
                  {entry.status}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

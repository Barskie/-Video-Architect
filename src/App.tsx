/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import {
  Video,
  Zap,
  Search,
  Music,
  Sparkles,
  Loader2,
  Bot,
  Copy,
  Check,
  Trash2,
  Pencil,
  Upload,
  AlertTriangle,
  Info,
  XCircle,
  Settings2,
  Download,
  History,
  RefreshCw,
  Lock,
  Film,
  Eye,
  Clapperboard,
  Paperclip,
  X,
} from 'lucide-react';
import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';
import {
  ASPECT_RATIOS,
  EXPORT_FORMATS,
  EXPORT_FORMAT_INFO,
  GENERATIVE_MODELS,
  MAX_SCRIPT_CHARS,
  PLATFORMS,
  SUPPORTED_FPS,
  exportBlueprint,
  type AssetSegment,
  type ExportFormat,
  type ProductionSettingsInput,
  type SegmentOperation,
  type VideoBlueprint,
  type VideoBreakdown,
  type VideoReview,
  type VideoTask,
} from './core';
import {
  api,
  getToken,
  setToken,
  type BlueprintSummary,
  type Capabilities,
  type MediaRecord,
  type RenderOptions,
  type RenderView,
  type VideoAnalysis,
} from './api';

function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

const LAST_ID_KEY = 'video-architect:lastBlueprintId';
const VERTICAL_PLATFORMS = new Set(['tiktok', 'youtube_shorts', 'instagram_reels']);
const card = 'bg-white border-2 border-black shadow-[4px_4px_0px_0px_rgba(0,0,0,1)]';
const label = 'text-[10px] font-black uppercase tracking-widest';
const input = 'w-full px-2 py-1.5 bg-white border-2 border-black text-xs font-bold focus:outline-none focus:bg-[#EFFFEF]';

function storage(key: string, value?: string | null): string | null {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* storage unavailable */
  }
  return null;
}

function downloadFile(content: string, fileName: string, contentType: string) {
  const a = document.createElement('a');
  const url = URL.createObjectURL(new Blob([content], { type: contentType }));
  a.href = url;
  a.download = fileName;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (key: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(key);
      setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500);
    });
  };
  return { copied, copy };
}

export default function App() {
  const [script, setScript] = useState('');
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<'auto' | 'ai' | 'heuristic'>('auto');
  const [settings, setSettings] = useState<Required<Omit<ProductionSettingsInput, 'targetDurationSec'>> & { targetDurationSec?: number }>({
    fps: 24,
    aspectRatio: '16:9',
    platform: 'generic',
    wordsPerMinute: 165,
    segmentMinSec: 2,
    segmentMaxSec: 4,
    hookMinSec: 3,
    hookMaxSec: 5,
    generativeModel: 'veo-3.1',
  });
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [blueprint, setBlueprint] = useState<VideoBlueprint | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [recent, setRecent] = useState<BlueprintSummary[]>([]);
  const [token, setTokenState] = useState(getToken());
  const [showAgents, setShowAgents] = useState(false);
  const [videoUrl, setVideoUrl] = useState('');
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [videoTask, setVideoTask] = useState<VideoTask>('plan_edit');
  const [videoNotes, setVideoNotes] = useState('');
  const [sampleFps, setSampleFps] = useState(1);
  const [compareToPlan, setCompareToPlan] = useState(false);
  const [watching, setWatching] = useState(false);
  const [analysis, setAnalysis] = useState<Exclude<VideoAnalysis, { task: 'plan_edit' }> | null>(null);
  const [footageNotes, setFootageNotes] = useState<string | null>(null);
  const [media, setMedia] = useState<MediaRecord[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);
  const videoFileRef = useRef<HTMLInputElement>(null);
  const { copied, copy } = useCopy();

  const refresh = async () => {
    try {
      setCaps(await api.capabilities());
      setRecent((await api.list()).blueprints);
      setMedia((await api.listMedia()).media);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  useEffect(() => {
    void refresh();
    const last = storage(LAST_ID_KEY);
    if (last) api.get(last).then(setBlueprint).catch(() => storage(LAST_ID_KEY, null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (blueprint) storage(LAST_ID_KEY, blueprint.id);
  }, [blueprint?.id]);

  const run = async (fn: () => Promise<VideoBlueprint | void>, spinner = setBusy) => {
    spinner(true);
    setError(null);
    try {
      const result = await fn();
      if (result) setBlueprint(result);
      setRecent((await api.list()).blueprints);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Request failed. Please try again.');
    } finally {
      spinner(false);
    }
  };

  const handleGenerate = () => {
    if (!script.trim()) return;
    setAnalysis(null);
    setFootageNotes(null);
    void run(() => api.analyze({ script, title: title.trim() || undefined, mode, settings }), setLoading);
  };

  const watchVideo = () => {
    if (!videoUrl.trim() && !videoFile) return;
    const opts = {
      task: videoTask,
      title: title.trim() || undefined,
      instructions: videoNotes.trim() || undefined,
      blueprintId: videoTask === 'review_cut' && compareToPlan && blueprint ? blueprint.id : undefined,
      sampleFps: sampleFps !== 1 ? sampleFps : undefined,
      settings,
    };
    void run(async () => {
      const result = videoFile ? await api.uploadVideo(videoFile, opts) : await api.analyzeVideoUrl(videoUrl.trim(), opts);
      if (result.task === 'plan_edit') {
        setAnalysis(null);
        setFootageNotes(result.footageSummary || null);
        return result.blueprint;
      }
      setAnalysis(result);
    }, setWatching);
  };

  const edit = (ops: SegmentOperation[]) => {
    if (!blueprint) return;
    void run(() => api.edit(blueprint.id, ops, blueprint.revision));
  };

  const attachMedia = (segmentId: string, file: File | null) => {
    if (!blueprint) return;
    void run(async () => {
      let ref: string | null = null;
      if (file) {
        const rec = await api.uploadMedia(file);
        setMedia((m) => [rec, ...m]);
        ref = rec.id;
      }
      return api.edit(blueprint.id, [{ op: 'update', segmentId, patch: { media: ref } }], blueprint.revision);
    });
  };

  const retime = () => {
    if (!blueprint) return;
    void run(() => api.retime(blueprint.id, settings, blueprint.revision));
  };

  const exportAs = (format: ExportFormat) => {
    if (!blueprint) return;
    const out = exportBlueprint(blueprint, format);
    downloadFile(out.content, out.filename, out.mimeType);
  };

  const importFile = async (file: File) => {
    const text = await file.text();
    void run(async () => api.import(JSON.parse(text)));
  };

  const updateSetting = <K extends keyof typeof settings>(key: K, value: (typeof settings)[K]) => {
    setSettings((s) => {
      const next = { ...s, [key]: value };
      if (key === 'platform') next.aspectRatio = VERTICAL_PLATFORMS.has(value as string) ? '9:16' : s.aspectRatio === '9:16' ? '16:9' : s.aspectRatio;
      return next;
    });
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const mcpUrl = caps?.mcp ?? `${origin}/mcp`;
  // Grok / Claude chat connectors: a single URL. With API_TOKEN set, the token goes in the path.
  const chatConnectorUrl = token.trim() ? `${mcpUrl}/k/${encodeURIComponent(token.trim())}` : mcpUrl;
  const localMcpConfig = JSON.stringify(
    { mcpServers: { 'video-architect': { command: 'npx', args: ['-y', 'github:Barskie/-Video-Architect', 'mcp'], env: { GEMINI_API_KEY: '<your key>' } } } },
    null,
    2,
  );
  const mcpConfig = useMemo(
    () =>
      JSON.stringify(
        {
          mcpServers: {
            'video-architect': {
              type: 'http',
              url: mcpUrl,
              ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
            },
          },
        },
        null,
        2,
      ),
    [mcpUrl, token],
  );

  return (
    <div className="min-h-screen bg-[#FFFFFF] text-[#000000] font-sans selection:bg-[#00FF00] selection:text-[#000000]">
      {/* Header */}
      <header className="border-b-2 border-black px-4 py-4 md:p-6 flex justify-between items-center sticky top-0 bg-white z-50 gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <div className="bg-[#00FF00] p-2 border-2 border-black shadow-[4px_4px_0px_0px_rgba(0,0,0,1)] shrink-0">
            <Video className="w-6 h-6" />
          </div>
          <h1 className="text-xl md:text-2xl font-black uppercase tracking-tighter truncate">Video Architect</h1>
        </div>
        <div className="flex items-center gap-3">
          <span className="hidden md:inline text-[10px] font-black uppercase tracking-widest opacity-50">
            {caps ? (caps.aiPlanner ? `AI: ${caps.aiPlanner.model}` : 'AI offline · heuristic mode') : 'Connecting…'}
          </span>
          <button
            onClick={() => setShowAgents((v) => !v)}
            className={cn('flex items-center gap-2 px-3 py-2 border-2 border-black text-[10px] font-black uppercase', showAgents ? 'bg-black text-[#00FF00]' : 'bg-white hover:bg-[#00FF00]')}
          >
            <Bot className="w-4 h-4" /> Agent Access
          </button>
        </div>
      </header>

      <AnimatePresence>
        {showAgents && (
          <motion.section
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="border-b-2 border-black bg-black text-white overflow-hidden"
          >
            <div className="max-w-7xl mx-auto p-6 grid gap-6 md:grid-cols-3 text-xs">
              <div className="space-y-2">
                <h3 className="text-[#00FF00] font-black uppercase tracking-widest text-[11px]">MCP (Claude, Cursor, agents)</h3>
                <p className="opacity-70">Streamable HTTP endpoint — add it to any MCP client:</p>
                <pre className="bg-white/10 p-3 overflow-x-auto font-mono text-[11px] leading-relaxed">{mcpConfig}</pre>
                <button onClick={() => copy('mcp', mcpConfig)} className="text-[10px] font-black uppercase flex items-center gap-1 text-[#00FF00]">
                  {copied === 'mcp' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />} Copy config
                </button>
                <p className="opacity-70">
                  Claude Code: <code className="text-[#00FF00]">claude mcp add --transport http video-architect {mcpUrl}</code>
                </p>
                <p className="opacity-70 pt-2">On your own computer (Claude Desktop, OpenClaw, Cursor, Grok CLI) — reads local files and renders there:</p>
                <pre className="bg-white/10 p-3 overflow-x-auto font-mono text-[11px] leading-relaxed">{localMcpConfig}</pre>
                <button onClick={() => copy('mcp-local', localMcpConfig)} className="text-[10px] font-black uppercase flex items-center gap-1 text-[#00FF00]">
                  {copied === 'mcp-local' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />} Copy local config
                </button>
              </div>
              <div className="space-y-2">
                <h3 className="text-[#00FF00] font-black uppercase tracking-widest text-[11px]">Grok & Claude chat</h3>
                <p className="opacity-70">
                  Grok: <a className="underline" href="https://grok.com/connectors" target="_blank" rel="noreferrer">grok.com/connectors</a> → New Connector → Custom.
                  Claude: Settings → Connectors → Add custom connector (also shows up in Claude Code). Paste:
                </p>
                <pre className="bg-white/10 p-3 overflow-x-auto font-mono text-[11px]">{chatConnectorUrl}</pre>
                <button onClick={() => copy('chat', chatConnectorUrl)} className="text-[10px] font-black uppercase flex items-center gap-1 text-[#00FF00]">
                  {copied === 'chat' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />} Copy connector URL
                </button>
                <p className="opacity-70">The server must be on the public internet (not localhost). Keep a URL with a token private.</p>
                <h3 className="text-[#00FF00] font-black uppercase tracking-widest text-[11px] pt-3">REST & discovery</h3>
                <ul className="space-y-1 font-mono text-[11px]">
                  <li><a className="underline" href="/api/v1/openapi.json" target="_blank" rel="noreferrer">/api/v1/openapi.json</a> — OpenAPI 3 spec</li>
                  <li><a className="underline" href="/llms.txt" target="_blank" rel="noreferrer">/llms.txt</a> — agent workflow guide</li>
                  <li><a className="underline" href="/.well-known/mcp.json" target="_blank" rel="noreferrer">/.well-known/mcp.json</a> — MCP server card</li>
                  <li><a className="underline" href="/health" target="_blank" rel="noreferrer">/health</a></li>
                </ul>
              </div>
              <div className="space-y-2">
                <h3 className="text-[#00FF00] font-black uppercase tracking-widest text-[11px]">API token</h3>
                <p className="opacity-70">Only needed if the server sets <code>API_TOKEN</code>. Stored in this browser.</p>
                <div className="flex gap-2">
                  <input
                    type="password"
                    value={token}
                    onChange={(e) => setTokenState(e.target.value)}
                    placeholder="Bearer token"
                    className="flex-1 px-2 py-1.5 bg-white text-black text-xs font-mono border-2 border-[#00FF00]"
                  />
                  <button
                    onClick={() => {
                      setToken(token.trim());
                      void refresh();
                    }}
                    className="px-3 bg-[#00FF00] text-black font-black uppercase text-[10px]"
                  >
                    Save
                  </button>
                </div>
              </div>
            </div>
          </motion.section>
        )}
      </AnimatePresence>

      <main className="max-w-7xl mx-auto grid grid-cols-1 lg:grid-cols-[400px_1fr] min-h-[calc(100vh-88px)]">
        {/* Sidebar */}
        <aside className="border-b-2 lg:border-b-0 lg:border-r-2 border-black p-4 md:p-8 bg-[#F5F5F5] lg:sticky lg:top-[88px] lg:h-[calc(100vh-88px)] overflow-y-auto">
          <div className="space-y-6">
            <section>
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <Zap className="w-4 h-4 text-[#00FF00] fill-[#00FF00]" />
                  <h2 className="text-sm font-black uppercase tracking-widest">Input Script</h2>
                </div>
                <span className={cn(label, 'opacity-40')}>
                  {script.length.toLocaleString()} / {MAX_SCRIPT_CHARS.toLocaleString()}
                </span>
              </div>
              <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Title (optional)" className={cn(input, 'mb-3')} maxLength={200} />
              <textarea
                value={script}
                onChange={(e) => setScript(e.target.value)}
                maxLength={MAX_SCRIPT_CHARS}
                placeholder="Paste your raw video script here... (e.g. 'In a world where AI takes over...')"
                className="w-full h-56 p-4 bg-white border-2 border-black shadow-[4px_4px_0px_0px_rgba(0,0,0,1)] focus:outline-none focus:shadow-[8px_8px_0px_0px_rgba(0,0,0,1)] transition-all resize-y font-mono text-sm"
              />
            </section>

            <section className="space-y-3">
              <div className="flex items-center gap-2">
                <Settings2 className="w-4 h-4" />
                <h3 className="text-sm font-black uppercase tracking-widest">Production</h3>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Platform">
                  <select className={input} value={settings.platform} onChange={(e) => updateSetting('platform', e.target.value as typeof settings.platform)}>
                    {PLATFORMS.map((p) => <option key={p} value={p}>{p.replace(/_/g, ' ')}</option>)}
                  </select>
                </Field>
                <Field label="Aspect">
                  <select className={input} value={settings.aspectRatio} onChange={(e) => updateSetting('aspectRatio', e.target.value as typeof settings.aspectRatio)}>
                    {ASPECT_RATIOS.map((a) => <option key={a}>{a}</option>)}
                  </select>
                </Field>
                <Field label="Frame rate">
                  <select className={input} value={settings.fps} onChange={(e) => updateSetting('fps', Number(e.target.value))}>
                    {SUPPORTED_FPS.map((f) => <option key={f} value={f}>{f} fps</option>)}
                  </select>
                </Field>
                <Field label="Video model">
                  <select className={input} value={settings.generativeModel} onChange={(e) => updateSetting('generativeModel', e.target.value as typeof settings.generativeModel)}>
                    {GENERATIVE_MODELS.map((m) => <option key={m}>{m}</option>)}
                  </select>
                </Field>
                <Field label="Words / min">
                  <input type="number" min={80} max={260} className={input} value={settings.wordsPerMinute} onChange={(e) => updateSetting('wordsPerMinute', Number(e.target.value) || 165)} />
                </Field>
                <Field label="Target sec">
                  <input
                    type="number"
                    min={1}
                    max={3600}
                    placeholder="auto"
                    className={input}
                    value={settings.targetDurationSec ?? ''}
                    onChange={(e) => updateSetting('targetDurationSec', e.target.value ? Number(e.target.value) : undefined)}
                  />
                </Field>
                <Field label="Segment min/max s">
                  <div className="flex gap-1">
                    <input type="number" min={0.5} max={10} step={0.5} className={input} value={settings.segmentMinSec} onChange={(e) => updateSetting('segmentMinSec', Number(e.target.value) || 2)} />
                    <input type="number" min={1} max={30} step={0.5} className={input} value={settings.segmentMaxSec} onChange={(e) => updateSetting('segmentMaxSec', Number(e.target.value) || 4)} />
                  </div>
                </Field>
                <Field label="Hook min/max s">
                  <div className="flex gap-1">
                    <input type="number" min={1} max={10} step={0.5} className={input} value={settings.hookMinSec} onChange={(e) => updateSetting('hookMinSec', Number(e.target.value) || 3)} />
                    <input type="number" min={1} max={15} step={0.5} className={input} value={settings.hookMaxSec} onChange={(e) => updateSetting('hookMaxSec', Number(e.target.value) || 5)} />
                  </div>
                </Field>
                <Field label="Planner">
                  <select className={input} value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
                    <option value="auto">auto</option>
                    <option value="ai" disabled={caps ? !caps.aiPlanner : false}>AI (Gemini)</option>
                    <option value="heuristic">heuristic (offline)</option>
                  </select>
                </Field>
              </div>
            </section>

            <button
              onClick={handleGenerate}
              disabled={loading || !script.trim()}
              className={cn(
                'w-full py-4 bg-[#00FF00] border-2 border-black font-black uppercase tracking-widest shadow-[6px_6px_0px_0px_rgba(0,0,0,1)] hover:translate-x-[-2px] hover:translate-y-[-2px] hover:shadow-[8px_8px_0px_0px_rgba(0,0,0,1)] active:translate-x-[2px] active:translate-y-[2px] active:shadow-[2px_2px_0px_0px_rgba(0,0,0,1)] transition-all flex items-center justify-center gap-3',
                (loading || !script.trim()) && 'opacity-50 cursor-not-allowed grayscale',
              )}
            >
              {loading ? <><Loader2 className="w-5 h-5 animate-spin" /> Analyzing...</> : <><Sparkles className="w-5 h-5" /> Generate Blueprint</>}
            </button>

            {blueprint && (
              <button onClick={retime} disabled={busy} className="w-full py-2 bg-white border-2 border-black text-[10px] font-black uppercase flex items-center justify-center gap-2 hover:bg-[#00FF00]">
                <RefreshCw className={cn('w-3 h-3', busy && 'animate-spin')} /> Apply settings to current blueprint
              </button>
            )}

            {error && (
              <div role="alert" className="p-4 bg-red-100 border-2 border-red-500 text-red-700 text-xs font-bold uppercase">
                {error}
              </div>
            )}

            <section className="space-y-3 pt-6 border-t-2 border-black/10">
              <div className="flex items-center gap-2">
                <Film className="w-4 h-4" />
                <h3 className="text-sm font-black uppercase tracking-widest">Watch a video</h3>
              </div>
              <p className="text-[10px] opacity-60 leading-snug">
                Gemini watches the frames and hears the audio, so it judges more than a transcript can.
                {caps && !caps.videoUnderstanding && <b className="block text-red-600 pt-1">Needs GEMINI_API_KEY on the server.</b>}
              </p>
              <Field label="Task">
                <select className={input} value={videoTask} onChange={(e) => setVideoTask(e.target.value as VideoTask)}>
                  <option value="plan_edit">Plan edit: raw footage → rough cut</option>
                  <option value="review_cut">Review my cut</option>
                  <option value="breakdown">Break down a reference video</option>
                </select>
              </Field>
              <input
                value={videoUrl}
                onChange={(e) => {
                  setVideoUrl(e.target.value);
                  if (e.target.value) setVideoFile(null);
                }}
                placeholder="YouTube or https video URL"
                className={input}
              />
              <div className="flex items-center gap-2">
                <button onClick={() => videoFileRef.current?.click()} className="px-2 py-1.5 border-2 border-black bg-white text-[10px] font-black uppercase hover:bg-[#00FF00] flex items-center gap-1">
                  <Upload className="w-3 h-3" /> Upload file
                </button>
                <span className="text-[10px] font-mono truncate opacity-70">{videoFile?.name ?? 'or paste a link'}</span>
                <input
                  ref={videoFileRef}
                  type="file"
                  accept="video/*"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0] ?? null;
                    setVideoFile(file);
                    if (file) setVideoUrl('');
                    e.target.value = '';
                  }}
                />
              </div>
              <textarea
                value={videoNotes}
                onChange={(e) => setVideoNotes(e.target.value)}
                rows={2}
                placeholder="Editor notes (optional): keep under 60s, cut the sponsor read…"
                className={cn(input, 'font-mono resize-y')}
              />
              <div className="flex items-center gap-3">
                <Field label="Sample fps">
                  <select className={input} value={sampleFps} onChange={(e) => setSampleFps(Number(e.target.value))}>
                    {[0.5, 1, 2, 5].map((v) => <option key={v} value={v}>{v} fps{v === 1 ? ' (default)' : v > 1 ? ' (tighter cuts)' : ' (long videos)'}</option>)}
                  </select>
                </Field>
                {videoTask === 'review_cut' && blueprint && (
                  <label className="flex items-center gap-1 text-[10px] font-bold uppercase pt-4">
                    <input type="checkbox" checked={compareToPlan} onChange={(e) => setCompareToPlan(e.target.checked)} /> vs. current plan
                  </label>
                )}
              </div>
              <button
                onClick={watchVideo}
                disabled={watching || (!videoUrl.trim() && !videoFile) || (caps ? !caps.videoUnderstanding : false)}
                className={cn(
                  'w-full py-3 bg-black text-[#00FF00] border-2 border-black font-black uppercase tracking-widest text-xs flex items-center justify-center gap-2 hover:bg-[#00FF00] hover:text-black transition-colors',
                  (watching || (!videoUrl.trim() && !videoFile)) && 'opacity-50 cursor-not-allowed',
                )}
              >
                {watching ? <><Loader2 className="w-4 h-4 animate-spin" /> Gemini is watching…</> : <><Eye className="w-4 h-4" /> Watch with Gemini</>}
              </button>
            </section>

            {blueprint && (
              <section className="space-y-3 pt-6 border-t-2 border-black/10">
                <h3 className={cn(label, 'opacity-50 flex items-center gap-2')}><Download className="w-3 h-3" /> Export</h3>
                <div className="grid grid-cols-2 gap-2">
                  {EXPORT_FORMATS.map((f) => (
                    <button
                      key={f}
                      title={EXPORT_FORMAT_INFO[f].description}
                      onClick={() => exportAs(f)}
                      className="p-2 bg-white border-2 border-black shadow-[3px_3px_0px_0px_rgba(0,0,0,1)] hover:bg-[#00FF00] transition-colors text-[10px] font-black uppercase text-left"
                    >
                      {EXPORT_FORMAT_INFO[f].label}
                      <span className="block font-mono font-normal normal-case opacity-50">.{EXPORT_FORMAT_INFO[f].ext}</span>
                    </button>
                  ))}
                </div>
                <p className="text-[10px] opacity-60 leading-snug">
                  Timeline exports reference <code>&lt;segment-id&gt;.mp4</code> placeholders — save generated clips with those names and they relink automatically.
                </p>
              </section>
            )}

            <section className="space-y-3 pt-6 border-t-2 border-black/10">
              <div className="flex items-center justify-between">
                <h3 className={cn(label, 'opacity-50 flex items-center gap-2')}><History className="w-3 h-3" /> Recent</h3>
                <button onClick={() => fileRef.current?.click()} className={cn(label, 'flex items-center gap-1 hover:text-[#00AA00]')}>
                  <Upload className="w-3 h-3" /> Import JSON
                </button>
                <input
                  ref={fileRef}
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void importFile(f);
                    e.target.value = '';
                  }}
                />
              </div>
              {recent.length === 0 ? (
                <p className="text-[10px] opacity-40 uppercase font-bold">No saved blueprints yet</p>
              ) : (
                <ul className="space-y-1">
                  {recent.map((r) => (
                    <li key={r.id}>
                      <button
                        onClick={() => void run(() => api.get(r.id))}
                        className={cn('w-full text-left px-2 py-1.5 border-2 text-[11px] font-bold truncate', blueprint?.id === r.id ? 'border-black bg-[#00FF00]' : 'border-transparent hover:border-black')}
                      >
                        {r.title} <span className="opacity-50 font-mono">· {r.totalDurationSec}s · r{r.revision}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </aside>

        {/* Results */}
        <div className="p-4 md:p-8 bg-white overflow-x-auto">
          <AnimatePresence mode="wait">
            {analysis ? (
              <motion.div key={`analysis-${analysis.task}`} initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} className="space-y-8">
                <button onClick={() => setAnalysis(null)} className="px-2 py-1 border-2 border-black text-[10px] font-black uppercase hover:bg-[#00FF00]">
                  ← {blueprint ? 'Back to blueprint' : 'Close'}
                </button>
                {analysis.task === 'review_cut' ? <ReviewPanel review={analysis.review} /> : <BreakdownPanel breakdown={analysis.breakdown} />}
              </motion.div>
            ) : !blueprint ? (
              <motion.div
                key="empty"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="h-full min-h-[50vh] flex flex-col items-center justify-center text-center space-y-6 opacity-20"
              >
                <Video className="w-24 h-24 stroke-[1px]" />
                <p className="text-2xl font-black uppercase tracking-tighter max-w-md">Awaiting Script Input for Production Analysis</p>
              </motion.div>
            ) : (
              <motion.div key={blueprint.id} initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} className="space-y-10">
                <BlueprintHeader blueprint={blueprint} onCopy={() => copy('json', JSON.stringify(blueprint, null, 2))} copied={copied === 'json'} onDelete={() => {
                  if (!confirm(`Delete "${blueprint.title}"?`)) return;
                  void run(async () => {
                    await api.remove(blueprint.id);
                    storage(LAST_ID_KEY, null);
                    setBlueprint(null);
                  });
                }} />

                {footageNotes && blueprint.source === 'gemini_video' && (
                  <p className="p-3 border-2 border-black bg-[#EFFFEF] text-xs"><b className="uppercase">Gemini watched the footage:</b> {footageNotes}</p>
                )}

                <RenderPanel
                  key={`render-${blueprint.id}`}
                  blueprint={blueprint}
                  caps={caps}
                  media={media}
                  onMediaAdded={(rec) => setMedia((m) => [rec, ...m])}
                  onBlueprintChanged={() => void run(() => api.get(blueprint.id))}
                />

                {blueprint.qa.length > 0 && <QaPanel blueprint={blueprint} />}

                <Timeline blueprint={blueprint} />

                <div className="space-y-6">
                  <div className="hidden xl:grid grid-cols-[90px_1.5fr_1.2fr_1.1fr_1.3fr] gap-6 border-b-4 border-black pb-4 text-[10px] font-black uppercase tracking-widest">
                    <div>Time</div>
                    <div>Script & Concept</div>
                    <div>Stock & Search</div>
                    <div>Viral & Audio</div>
                    <div>AI Prompt</div>
                  </div>
                  {blueprint.segments.map((seg, i) => (
                    <SegmentRow
                      key={seg.id}
                      seg={seg}
                      index={i}
                      model={blueprint.settings.generativeModel}
                      busy={busy}
                      canDelete={blueprint.segments.length > 1}
                      onEdit={edit}
                      mediaName={seg.media ? (media.find((m) => m.id === seg.media)?.name ?? seg.media) : null}
                      onAttach={(file) => attachMedia(seg.id, file)}
                      copied={copied === seg.id}
                      onCopy={() => copy(seg.id, seg.generationPrompt)}
                    />
                  ))}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </main>

      <footer className="border-t-2 border-black bg-black text-white py-2 overflow-hidden whitespace-nowrap">
        <motion.div
          animate={{ x: [0, -1000] }}
          transition={{ duration: 20, repeat: Infinity, ease: 'linear' }}
          className="flex gap-12 text-[10px] font-black uppercase tracking-[0.5em]"
        >
          <span>VIDEO ARCHITECT // SCRIPT OR FOOTAGE IN, MP4 OUT // MCP READY // OTIO · FCPXML · EDL · XML // FRAME-ACCURATE TIMING // VOICEOVER · B-ROLL · CAPTIONS // AGENT API</span>
          <span>VIDEO ARCHITECT // SCRIPT OR FOOTAGE IN, MP4 OUT // MCP READY // OTIO · FCPXML · EDL · XML // FRAME-ACCURATE TIMING // VOICEOVER · B-ROLL · CAPTIONS // AGENT API</span>
        </motion.div>
      </footer>
    </div>
  );
}

function RenderPanel(props: {
  blueprint: VideoBlueprint;
  caps: Capabilities | null;
  media: MediaRecord[];
  onMediaAdded: (rec: MediaRecord) => void;
  onBlueprintChanged: () => void;
}) {
  const { blueprint, caps } = props;
  const rendering = caps?.rendering ?? null;
  const generators = caps?.generators ?? [];
  const [opts, setOpts] = useState<RenderOptions>({ voiceover: 'auto', captions: true, titles: true, quality: 'draft', findBroll: false, clipRights: 'reusable', generateBroll: false, brollProvider: 'auto', brollKind: 'video' });
  const chosenGen = (opts.brollProvider === 'auto' || !opts.brollProvider
    ? generators.find((g) => g.kinds.includes(opts.brollKind ?? 'video'))
    : generators.find((g) => g.provider === opts.brollProvider)) ?? null;
  const [job, setJob] = useState<RenderView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const footageRef = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  useEffect(() => () => void (alive.current = false), []);

  const needsFootage = blueprint.segments.some((s) => s.sourceInSec !== null);
  const footage = opts.sourceMedia ?? blueprint.sourceMedia?.ref;
  const footageName = footage ? (props.media.find((m) => m.id === footage)?.name ?? blueprint.sourceMedia?.name ?? footage) : null;
  const running = job?.status === 'queued' || job?.status === 'running';
  const cards = blueprint.segments.filter((s) => !s.media && !(s.sourceInSec !== null && footage)).length;

  const start = async () => {
    setErr(null);
    try {
      let view = await api.render(blueprint.id, opts);
      setJob(view);
      while (alive.current && (view.status === 'queued' || view.status === 'running')) {
        view = await api.getRender(view.id, 20);
        if (alive.current) setJob(view);
      }
      if (view.status === 'done' && view.blueprintRevision !== blueprint.revision) props.onBlueprintChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  const uploadFootage = async (file: File) => {
    setUploading(true);
    setErr(null);
    try {
      const rec = await api.uploadMedia(file);
      props.onMediaAdded(rec);
      setOpts((o) => ({ ...o, sourceMedia: rec.id }));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setUploading(false);
    }
  };

  const readySources = (caps?.clipSources ?? []).filter((s) => s.ready).map((s) => s.source);
  const toggle = (key: 'captions' | 'titles' | 'findBroll' | 'generateBroll') => setOpts((o) => ({ ...o, [key]: !o[key] }));

  return (
    <section className={cn(card, 'p-4 md:p-6 space-y-4')}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-black uppercase tracking-widest flex items-center gap-2">
          <Clapperboard className="w-4 h-4" /> Render video
        </h3>
        <span className="text-[10px] font-mono opacity-60">
          {rendering
            ? `ffmpeg ${rendering.ffmpeg} · voice: ${rendering.voiceover ? rendering.voiceover.provider : 'none'}${generators.length ? ` · B-roll: ${generators.map((g) => g.label).join(', ')}` : ''}`
            : 'ffmpeg not installed on the server'}
        </span>
      </div>

      {!rendering ? (
        <p className="text-xs">Install ffmpeg where the server runs (macOS: <code>brew install ffmpeg</code>, Ubuntu: <code>sudo apt install ffmpeg</code>), then reload.</p>
      ) : (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4 text-xs">
            <label className="space-y-1 block">
              <span className={cn(label, 'opacity-60')}>Voiceover</span>
              <select className={input} value={opts.voiceover} onChange={(e) => setOpts({ ...opts, voiceover: e.target.value as RenderOptions['voiceover'] })}>
                <option value="auto">Auto ({rendering.voiceover?.provider ?? 'none available'})</option>
                <option value="gemini" disabled={!caps?.videoUnderstanding}>Gemini voice</option>
                <option value="system">Computer voice</option>
                <option value="none">No voiceover</option>
              </select>
            </label>
            <label className="space-y-1 block">
              <span className={cn(label, 'opacity-60')}>Quality</span>
              <select className={input} value={opts.quality} onChange={(e) => setOpts({ ...opts, quality: e.target.value as RenderOptions['quality'] })}>
                <option value="draft">Draft · 540p fast</option>
                <option value="standard">Standard · 1080p</option>
                <option value="high">High · 1080p slow</option>
              </select>
            </label>
            <div className="space-y-1">
              <span className={cn(label, 'opacity-60')}>Text</span>
              <div className="flex flex-col gap-1">
                <label className="flex items-center gap-2"><input type="checkbox" checked={opts.captions} onChange={() => toggle('captions')} /> Captions</label>
                <label className="flex items-center gap-2"><input type="checkbox" checked={opts.titles} onChange={() => toggle('titles')} /> On-screen text</label>
              </div>
            </div>
            <div className="space-y-1">
              <span className={cn(label, 'opacity-60')}>B-roll</span>
              <label className={cn('flex items-center gap-2', !readySources.length && 'opacity-40')} title={readySources.length ? `Searches ${readySources.join(', ')} for every shot without footage. Free.` : 'No clip source is set up on the server'}>
                <input type="checkbox" disabled={!readySources.length} checked={opts.findBroll} onChange={() => toggle('findBroll')} /> Find real clips (free)
              </label>
              {opts.findBroll && (
                <select aria-label="Which clips may be used" className={input} value={opts.clipRights} onChange={(e) => setOpts({ ...opts, clipRights: e.target.value as RenderOptions['clipRights'] })}>
                  <option value="reusable">Free-to-use clips only</option>
                  <option value="any">Any clip (check rights yourself)</option>
                </select>
              )}
              <label className={cn('flex items-center gap-2', !generators.length && 'opacity-40')} title={generators.length ? 'Generates a clip or image for every shot without footage (billed by the provider).' : 'Set FAL_KEY, HF_API_KEY_ID/SECRET, OPENROUTER_API_KEY or GEMINI_API_KEY on the server'}>
                <input type="checkbox" disabled={!generators.length} checked={opts.generateBroll} onChange={() => toggle('generateBroll')} /> Generate missing shots
              </label>
              {opts.generateBroll && (
                <div className="space-y-1">
                  <select aria-label="B-roll provider" className={input} value={opts.brollProvider} onChange={(e) => setOpts({ ...opts, brollProvider: e.target.value as RenderOptions['brollProvider'], brollModel: undefined })}>
                    <option value="auto">Auto ({generators[0]?.label})</option>
                    {generators.map((g) => <option key={g.provider} value={g.provider}>{g.label}</option>)}
                  </select>
                  <select aria-label="Generate video or images" className={input} value={opts.brollKind} onChange={(e) => setOpts({ ...opts, brollKind: e.target.value as RenderOptions['brollKind'] })}>
                    <option value="video" disabled={chosenGen ? !chosenGen.kinds.includes('video') : false}>Video clips</option>
                    <option value="image" disabled={chosenGen ? !chosenGen.kinds.includes('image') : false}>Images (cheaper)</option>
                  </select>
                  <input aria-label="Model id" className={input} placeholder={chosenGen?.models[opts.brollKind ?? 'video'] ?? 'model id'} value={opts.brollModel ?? ''} onChange={(e) => setOpts({ ...opts, brollModel: e.target.value || undefined })} />
                </div>
              )}
              <p className="text-[10px] opacity-60 leading-snug">Or attach your own clips with <Paperclip className="w-3 h-3 inline" /> on each shot.</p>
            </div>
          </div>

          {needsFootage && (
            <div className="flex flex-wrap items-center gap-2 text-xs p-2 border-2 border-dashed border-black">
              <span className={cn(label, 'opacity-60')}>A-roll footage:</span>
              <span className="font-mono truncate max-w-[220px]">{footageName ?? 'none — shots will be cards'}</span>
              <input ref={footageRef} type="file" accept="video/*" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void uploadFootage(f); e.target.value = ''; }} />
              <button onClick={() => footageRef.current?.click()} disabled={uploading} className="px-2 py-1 border-2 border-black text-[10px] font-black uppercase hover:bg-[#00FF00] flex items-center gap-1">
                {uploading ? <Loader2 className="w-3 h-3 animate-spin" /> : <Upload className="w-3 h-3" />} {footage ? 'Replace' : 'Upload footage'}
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3">
            <button
              onClick={() => void start()}
              disabled={running || uploading}
              className="px-5 py-3 bg-[#00FF00] border-2 border-black text-xs font-black uppercase flex items-center gap-2 shadow-[3px_3px_0px_0px_rgba(0,0,0,1)] active:translate-y-0.5 disabled:opacity-50"
            >
              {running ? <Loader2 className="w-4 h-4 animate-spin" /> : <Clapperboard className="w-4 h-4" />}
              {running ? 'Rendering…' : job?.status === 'done' ? 'Render again' : 'Render MP4'}
            </button>
            {cards > 0 && !opts.generateBroll && !opts.findBroll && (
              <span className="text-[10px] opacity-60">{cards} of {blueprint.segments.length} shots have no footage yet and render as captioned cards.</span>
            )}
          </div>

          {running && job && (
            <div className="space-y-1" role="status" aria-live="polite">
              <div className="h-3 border-2 border-black bg-white">
                <div className="h-full bg-black transition-all" style={{ width: `${Math.round(job.progress * 100)}%` }} />
              </div>
              <p className="text-[10px] font-mono opacity-70">{job.message}</p>
            </div>
          )}

          {(err || job?.status === 'error') && (
            <p className="p-2 border-2 border-red-600 bg-red-50 text-xs text-red-700">{err ?? job?.error?.message}</p>
          )}

          {job?.status === 'done' && job.video && (
            <div className="grid gap-4 md:grid-cols-[minmax(0,320px)_1fr] items-start">
              <video key={job.id} src={job.video.downloadUrl} controls playsInline className="w-full max-h-[70vh] bg-black border-2 border-black" />
              <div className="space-y-2 text-xs">
                <p className="font-mono">
                  {job.video.width}×{job.video.height} · {job.video.durationSec}s · {(job.video.bytes / 1048576).toFixed(1)}MB
                  {job.voiceover ? ` · voice: ${job.voiceover}` : ''}
                  {job.foundClips?.length ? ` · ${job.foundClips.length} clips found` : ''}
                  {job.generatedClips ? ` · ${job.generatedClips} generated (${job.generator?.provider ?? 'AI'})` : ''}
                </p>
                <a href={`${job.video.downloadUrl}?download=1`} className="inline-flex items-center gap-2 px-3 py-2 border-2 border-black text-[10px] font-black uppercase hover:bg-[#00FF00]">
                  <Download className="w-3 h-3" /> Download MP4
                </a>
                {job.warnings && job.warnings.length > 0 && (
                  <ul className="space-y-1 pt-2">
                    {job.warnings.map((w, i) => (
                      <li key={i} className="flex gap-2 text-[11px]"><AlertTriangle className="w-3 h-3 shrink-0 mt-0.5 text-yellow-600" /> {w}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function Field({ label: text, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className={cn(label, 'opacity-60')}>{text}</span>
      {children}
    </label>
  );
}

function BlueprintHeader({ blueprint, onCopy, copied, onDelete }: { blueprint: VideoBlueprint; onCopy: () => void; copied: boolean; onDelete: () => void }) {
  const s = blueprint.settings;
  return (
    <header className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-block bg-black text-white px-3 py-1 text-[10px] font-black uppercase tracking-[0.2em]">Production Blueprint</div>
        <span className="font-mono text-[10px] opacity-50">{blueprint.id} · rev {blueprint.revision} · {blueprint.source}</span>
        <div className="ml-auto flex gap-2">
          <button onClick={onCopy} className="px-2 py-1 border-2 border-black text-[10px] font-black uppercase flex items-center gap-1 hover:bg-[#00FF00]">
            {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />} JSON
          </button>
          <button onClick={onDelete} aria-label="Delete blueprint" className="px-2 py-1 border-2 border-black text-[10px] font-black uppercase hover:bg-red-500 hover:text-white">
            <Trash2 className="w-3 h-3" />
          </button>
        </div>
      </div>
      <h2 className="text-4xl md:text-6xl font-black uppercase tracking-tighter leading-none break-words">{blueprint.title}</h2>
      {blueprint.overallTone && <p className="text-lg md:text-xl font-medium italic text-gray-500">Tone: {blueprint.overallTone}</p>}
      <div className="flex flex-wrap gap-2 pt-1">
        {[
          `${blueprint.totalDurationSec}s`,
          `${blueprint.segments.length} shots`,
          `${s.fps} fps`,
          s.aspectRatio,
          s.platform.replace(/_/g, ' '),
          s.generativeModel,
          `hook ${s.hookMinSec}-${s.hookMaxSec}s`,
          ...(blueprint.sourceMedia ? [`A-roll: ${blueprint.sourceMedia.name}`] : []),
        ].map((t) => (
          <span key={t} className="px-2 py-1 border-2 border-black text-[10px] font-black uppercase">{t}</span>
        ))}
      </div>
    </header>
  );
}

function QaPanel({ blueprint }: { blueprint: VideoBlueprint }) {
  const icon = { error: XCircle, warning: AlertTriangle, info: Info } as const;
  const tone = { error: 'bg-red-100 border-red-500', warning: 'bg-yellow-50 border-yellow-500', info: 'bg-gray-50 border-gray-400' } as const;
  return (
    <section className="space-y-2">
      <h3 className={label}>Quality checks</h3>
      <ul className="space-y-2">
        {blueprint.qa.map((q, i) => {
          const Icon = icon[q.level];
          return (
            <li key={i} className={cn('flex gap-2 items-start p-2 border-2 text-xs', tone[q.level])}>
              <Icon className="w-4 h-4 shrink-0 mt-0.5" />
              <span><b className="font-mono">{q.code}</b>{q.segmentId && <span className="font-mono opacity-60"> · {q.segmentId}</span>} — {q.message}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Timeline({ blueprint }: { blueprint: VideoBlueprint }) {
  return (
    <div className="space-y-1" aria-label="Timeline overview">
      <div className="flex h-8 border-2 border-black overflow-hidden">
        {blueprint.segments.map((seg, i) => (
          <a
            key={seg.id}
            href={`#${seg.id}`}
            title={`${seg.id} · ${seg.durationSec}s`}
            style={{ flexGrow: seg.durationFrames }}
            className={cn('border-r border-black last:border-r-0 hover:opacity-70 min-w-[2px]', seg.isHook ? 'bg-[#00FF00]' : i % 2 ? 'bg-black' : 'bg-gray-400')}
          />
        ))}
      </div>
      <div className="flex justify-between font-mono text-[10px] opacity-50">
        <span>00:00:00:00</span>
        <span>{blueprint.segments.at(-1)?.endTimestamp}</span>
      </div>
    </div>
  );
}

function SegmentRow(props: {
  seg: AssetSegment;
  index: number;
  model: string;
  busy: boolean;
  canDelete: boolean;
  copied: boolean;
  onCopy: () => void;
  onEdit: (ops: SegmentOperation[]) => void;
  mediaName: string | null;
  onAttach: (file: File | null) => void;
}) {
  const { seg, index, busy } = props;
  const attachRef = useRef<HTMLInputElement>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState({ segment: seg.segment, visualConcept: seg.visualConcept, onScreenText: seg.onScreenText, generationPrompt: seg.generationPrompt, durationSec: '' });

  useEffect(() => {
    setDraft({
      segment: seg.segment,
      visualConcept: seg.visualConcept,
      onScreenText: seg.onScreenText,
      generationPrompt: seg.generationPrompt,
      durationSec: seg.durationLocked ? String(seg.durationSec) : '',
    });
  }, [seg]);

  const save = () => {
    const dur = draft.durationSec.trim();
    props.onEdit([
      {
        op: 'update',
        segmentId: seg.id,
        patch: {
          segment: draft.segment,
          visualConcept: draft.visualConcept,
          onScreenText: draft.onScreenText,
          generationPrompt: draft.generationPrompt,
          durationSec: dur ? Number(dur) : null,
        },
      },
    ]);
    setEditing(false);
  };

  const link = 'flex items-center gap-2 text-[10px] font-black uppercase hover:text-[#00AA00] transition-colors';

  return (
    <motion.div
      id={seg.id}
      initial={{ opacity: 0, x: -20 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ delay: Math.min(index, 10) * 0.05 }}
      className="grid grid-cols-1 xl:grid-cols-[90px_1.5fr_1.2fr_1.1fr_1.3fr] gap-4 xl:gap-6 border-b-2 border-black/10 pb-8 pt-4 group hover:bg-[#F5F5F5] -mx-4 px-4 transition-colors relative scroll-mt-28"
    >
      {seg.isHook && (
        <div className="absolute -left-2 top-0 bg-[#00FF00] text-black text-[8px] font-black uppercase px-2 py-0.5 border border-black shadow-[2px_2px_0px_0px_rgba(0,0,0,1)] z-10">
          Hook Moment
        </div>
      )}
      <div className="font-mono text-sm font-bold pt-1 space-y-1">
        <div>{seg.timestamp}</div>
        <div className="text-[10px] opacity-50 flex items-center gap-1">
          {seg.durationSec}s {seg.durationLocked && <Lock className="w-3 h-3" aria-label="Duration locked" />}
        </div>
        <div className="text-[9px] opacity-40 break-all">{seg.id}</div>
        {seg.sourceInSec !== null && (
          <div className="text-[9px] font-black uppercase bg-black text-white px-1 py-0.5 inline-block" title="A-roll source range">
            SRC {seg.sourceInSec}→{seg.sourceOutSec}s{!seg.broll && ' · on cam'}
          </div>
        )}
        {props.mediaName && (
          <div className="text-[9px] font-black uppercase bg-[#00FF00] border border-black px-1 py-0.5 flex items-center gap-1 max-w-[90px]" title={`B-roll: ${props.mediaName}`}>
            <Film className="w-3 h-3 shrink-0" />
            <span className="truncate">{props.mediaName}</span>
            <button aria-label="Remove B-roll" disabled={busy} onClick={() => props.onAttach(null)} className="shrink-0 hover:text-red-600">
              <X className="w-3 h-3" />
            </button>
          </div>
        )}
        <input
          ref={attachRef}
          type="file"
          accept="video/*,image/*"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) props.onAttach(f);
            e.target.value = '';
          }}
        />
        <div className="flex gap-1 pt-2 xl:opacity-0 group-hover:opacity-100 transition-opacity">
          <button aria-label="Attach B-roll clip or image" title="Attach your own B-roll (video or image)" disabled={busy} onClick={() => attachRef.current?.click()} className="p-1 border-2 border-black bg-white hover:bg-[#00FF00]">
            <Paperclip className="w-3 h-3" />
          </button>
          <button aria-label="Edit segment" disabled={busy} onClick={() => setEditing((v) => !v)} className="p-1 border-2 border-black bg-white hover:bg-[#00FF00]">
            <Pencil className="w-3 h-3" />
          </button>
          {props.canDelete && (
            <button aria-label="Delete segment" disabled={busy} onClick={() => props.onEdit([{ op: 'delete', segmentId: seg.id }])} className="p-1 border-2 border-black bg-white hover:bg-red-500 hover:text-white">
              <Trash2 className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      {editing ? (
        <div className="xl:col-span-4 space-y-3 p-4 border-2 border-black bg-white">
          <EditField label="Narration" value={draft.segment} onChange={(v) => setDraft({ ...draft, segment: v })} rows={2} />
          <EditField label="Visual concept" value={draft.visualConcept} onChange={(v) => setDraft({ ...draft, visualConcept: v })} rows={2} />
          <div className="grid md:grid-cols-2 gap-3">
            <EditField label="On-screen text" value={draft.onScreenText} onChange={(v) => setDraft({ ...draft, onScreenText: v })} rows={1} />
            <label className="block space-y-1">
              <span className={cn(label, 'opacity-60')}>Lock duration (s, blank = auto)</span>
              <input type="number" min={0.1} max={60} step={0.1} className={input} value={draft.durationSec} onChange={(e) => setDraft({ ...draft, durationSec: e.target.value })} />
            </label>
          </div>
          <EditField label={`${props.model} prompt`} value={draft.generationPrompt} onChange={(v) => setDraft({ ...draft, generationPrompt: v })} rows={4} />
          <div className="flex gap-2">
            <button onClick={save} disabled={!draft.segment.trim()} className="px-4 py-2 bg-[#00FF00] border-2 border-black text-[10px] font-black uppercase">Save</button>
            <button onClick={() => setEditing(false)} className="px-4 py-2 bg-white border-2 border-black text-[10px] font-black uppercase">Cancel</button>
          </div>
        </div>
      ) : (
        <>
          <div className="space-y-4">
            <div className={cn(card, 'p-4')}>
              <p className="text-sm font-bold italic leading-relaxed">"{seg.segment}"</p>
            </div>
            <div className="space-y-1">
              <span className={cn(label, 'opacity-50')}>Visual Concept</span>
              <p className="text-xs font-medium">{seg.visualConcept}</p>
              <p className="text-[10px] font-mono opacity-60">{seg.shotType} · {seg.cameraMovement} · in: {seg.transition}</p>
              {seg.onScreenText && <p className="text-[10px] font-black uppercase bg-black text-white inline-block px-2 py-0.5">TXT: {seg.onScreenText}</p>}
            </div>
          </div>

          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              {seg.stockQuery.map((q, j) => (
                <span key={j} className="px-2 py-1 bg-black text-white text-[9px] font-bold uppercase">{q}</span>
              ))}
            </div>
            <div className="grid grid-cols-1 gap-2">
              <a href={seg.searchLinks.youtube} target="_blank" rel="noopener noreferrer" className={link}><Search className="w-3 h-3" /> YouTube (4K)</a>
              <a href={seg.searchLinks.movieClips} target="_blank" rel="noopener noreferrer" className={link}><Search className="w-3 h-3" /> Movie Scenes</a>
              <a href={seg.searchLinks.pexels} target="_blank" rel="noopener noreferrer" className={link}><Search className="w-3 h-3" /> Pexels Stock</a>
              <a href={seg.searchLinks.pixabay} target="_blank" rel="noopener noreferrer" className={link}><Search className="w-3 h-3" /> Pixabay Stock</a>
            </div>
          </div>

          <div className="space-y-4">
            <div className="space-y-2">
              <a href={seg.searchLinks.tiktok} target="_blank" rel="noopener noreferrer" className={link}><Search className="w-3 h-3" /> TikTok Memes</a>
              <a href={seg.searchLinks.giphy} target="_blank" rel="noopener noreferrer" className={link}><Search className="w-3 h-3" /> Giphy Reaction</a>
            </div>
            {seg.memeReference && (
              <div className={cn(card, 'p-3')}>
                <p className="text-[10px] font-black uppercase leading-tight">{seg.memeReference}</p>
              </div>
            )}
            {(seg.audioVibe || seg.sfx) && (
              <div className="flex items-center gap-2 text-[10px] font-black uppercase text-[#00FF00] bg-black p-1 px-2">
                <Music className="w-3 h-3 shrink-0" /> {[seg.audioVibe, seg.sfx].filter(Boolean).join(' · ')}
              </div>
            )}
          </div>

          <div className="space-y-2">
            <div className="p-4 bg-black text-[#00FF00] font-mono text-[10px] leading-relaxed border-2 border-black">{seg.generationPrompt}</div>
            <button
              onClick={props.onCopy}
              className="w-full py-2 bg-white border-2 border-black text-[10px] font-black uppercase flex items-center justify-center gap-2 hover:bg-[#00FF00] transition-colors active:translate-y-0.5"
            >
              {props.copied ? <><Check className="w-3 h-3" /> Copied</> : <><Copy className="w-3 h-3" /> Copy Prompt</>}
            </button>
          </div>
        </>
      )}
    </motion.div>
  );
}

function EditField({ label: text, value, onChange, rows }: { label: string; value: string; onChange: (v: string) => void; rows: number }) {
  return (
    <label className="block space-y-1">
      <span className={cn(label, 'opacity-60')}>{text}</span>
      <textarea rows={rows} value={value} onChange={(e) => onChange(e.target.value)} className={cn(input, 'font-mono resize-y')} />
    </label>
  );
}

const fmt = (sec: number) => `${Math.floor(sec / 60)}:${(sec % 60).toFixed(1).padStart(4, '0')}`;

function Score({ label: text, value }: { label: string; value: number }) {
  return (
    <div className={cn(card, 'p-4 text-center min-w-[110px]')}>
      <div className="text-4xl font-black">{value}<span className="text-base opacity-40">/10</span></div>
      <div className={cn(label, 'opacity-60')}>{text}</div>
    </div>
  );
}

function ReviewPanel({ review }: { review: VideoReview }) {
  const sev = { high: 'bg-red-500 text-white', medium: 'bg-yellow-300', low: 'bg-gray-200' } as const;
  return (
    <section className="space-y-6">
      <div className="inline-block bg-black text-white px-3 py-1 text-[10px] font-black uppercase tracking-[0.2em]">Cut review · Gemini watched it</div>
      <div className="flex flex-wrap gap-4">
        <Score label="Overall" value={review.overallScore} />
        <Score label={`Hook · ends ${fmt(review.hook.endsAtSec)}`} value={review.hook.score} />
        <div className={cn(card, 'p-4 flex-1 min-w-[220px] text-sm')}>{review.summary}</div>
      </div>
      <div className="grid md:grid-cols-2 gap-4 text-xs">
        <div className={cn(card, 'p-4 space-y-1')}><h4 className={label}>Hook · {review.hook.technique}</h4><p>{review.hook.notes}</p></div>
        <div className={cn(card, 'p-4 space-y-1')}><h4 className={label}>Pacing · avg shot {review.pacing.averageShotSec}s</h4><p>{review.pacing.notes}</p></div>
      </div>
      <div className="space-y-2">
        <h4 className={label}>Timestamped fixes</h4>
        {review.issues.map((i, n) => (
          <div key={n} className="grid grid-cols-[90px_70px_1fr] md:grid-cols-[90px_70px_1fr_1fr] gap-3 items-start border-b-2 border-black/10 pb-2 text-xs">
            <span className="font-mono font-bold">{fmt(i.atSec)}{i.endSec ? `–${fmt(i.endSec)}` : ''}</span>
            <span className={cn('text-[9px] font-black uppercase px-1 py-0.5 text-center', sev[i.severity])}>{i.severity}</span>
            <span><b className="uppercase text-[10px]">{i.category}</b> — {i.note}</span>
            <span className="col-span-3 md:col-span-1 bg-[#EFFFEF] p-1"><b>Fix:</b> {i.fix}</span>
          </div>
        ))}
      </div>
      {review.strengths.length > 0 && (
        <ul className="text-xs space-y-1">{review.strengths.map((s, i) => <li key={i}>✓ {s}</li>)}</ul>
      )}
    </section>
  );
}

function BreakdownPanel({ breakdown: b }: { breakdown: VideoBreakdown }) {
  return (
    <section className="space-y-6">
      <div className="inline-block bg-black text-white px-3 py-1 text-[10px] font-black uppercase tracking-[0.2em]">Reference breakdown · Gemini watched it</div>
      <p className="text-lg font-medium">{b.summary}</p>
      <div className="flex flex-wrap gap-2">
        {[`${b.durationSec}s`, `${b.shots.length} shots`, `avg shot ${b.averageShotSec}s`, `hook ends ${fmt(b.hook.endsAtSec)}`].map((t) => (
          <span key={t} className="px-2 py-1 border-2 border-black text-[10px] font-black uppercase">{t}</span>
        ))}
      </div>
      <div className={cn(card, 'p-4 text-xs space-y-1')}>
        <h4 className={label}>Hook · {b.hook.technique}</h4>
        <p>{b.hook.whyItWorks}</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs border-collapse">
          <thead><tr className="border-b-4 border-black text-left">{['In', 'Out', 'Shot', "What's on screen", 'Text', 'Audio'].map((h) => <th key={h} className={cn(label, 'py-2 pr-3')}>{h}</th>)}</tr></thead>
          <tbody>
            {b.shots.map((s, i) => (
              <tr key={i} className="border-b-2 border-black/10 align-top">
                <td className="font-mono py-2 pr-3">{fmt(s.startSec)}</td>
                <td className="font-mono py-2 pr-3">{fmt(s.endSec)}</td>
                <td className="py-2 pr-3">{s.shotType}</td>
                <td className="py-2 pr-3">{s.description}</td>
                <td className="py-2 pr-3 font-bold">{s.onScreenText}</td>
                <td className="py-2 pr-3">{s.audio}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="grid md:grid-cols-2 gap-4 text-xs">
        <div className={cn(card, 'p-4')}><h4 className={label}>Style notes</h4><ul className="list-disc pl-4 pt-2 space-y-1">{b.styleNotes.map((n, i) => <li key={i}>{n}</li>)}</ul></div>
        <div className={cn(card, 'p-4')}><h4 className={label}>How to replicate</h4><ul className="list-disc pl-4 pt-2 space-y-1">{b.replicationTips.map((n, i) => <li key={i}>{n}</li>)}</ul></div>
      </div>
    </section>
  );
}

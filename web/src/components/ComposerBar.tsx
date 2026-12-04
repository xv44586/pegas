import React, { useMemo, useRef, useState } from 'react';
import { Plus, ArrowUp, SlidersHorizontal, X, Check, Paperclip } from 'lucide-react';
import { ComposerTargetChip } from './studio/ComposerTargetChip.js';
import type { Project, Task } from '@pegas/contracts';
import { pegasApi, type ApprovalPolicy, type ExecutorHealthItem, type UploadedAttachment } from '../api/client.js';

export interface LocalAttachmentItem {
  attachment: UploadedAttachment;
  previewUrl?: string;
}

export interface ComposerBarProps {
  draft: string;
  onDraftChange: (v: string) => void;
  projects: Project[];
  tasks: Task[];
  targetTask?: Task | null;
  steerMode?: 'append' | 'steer' | 'supersede';
  onSteerModeChange?: (mode: 'append' | 'steer' | 'supersede') => void;
  onClearTarget?: () => void;
  onFocusChange?: (focused: boolean) => void;
  defaultExecutor: string;
  executors: ExecutorHealthItem[];
  approvalPolicy: ApprovalPolicy;
  sending: boolean;
  onSubmit: (text: string, attachments: UploadedAttachment[]) => void;
  onQuickSetting: (patch: { defaultExecutor?: string; approvalPolicy?: ApprovalPolicy }) => Promise<void>;
}

const ACCEPT_FILES = '.png,.jpg,.jpeg,.webp,.gif,.pdf,.docx,.xlsx,.pptx,.doc,.xls,.ppt,.txt,.md,.json,.csv,.yaml,.yml,.ts,.tsx,.js,.jsx,.py,.go,.rs,.sql,.log';

const POLICY_OPTIONS: Array<{ id: ApprovalPolicy; label: string; desc: string }> = [
  { id: 'read_only', label: '只读探索', desc: '仅允许读取与检索，写入拦截' },
  { id: 'ask', label: '常规审批', desc: '常规读写放行，高危与越界挂起确认' },
  { id: 'workspace_auto', label: '工作区自动', desc: '工作区内自动执行（污点外发仍强审）' },
];

const SLASH_COMMANDS = [
  { token: '/tasks', desc: '查看当前后台任务状态' },
  { token: '/waiting', desc: '查看待审批、待续跑、定时与待发队列' },
  { token: '/stop', desc: '中止当前活跃任务' },
  { token: '/team', desc: '拉起临时 Agent Team 黑盒协同' },
];

export const ComposerBar: React.FC<ComposerBarProps> = ({
  draft,
  onDraftChange,
  projects,
  tasks,
  targetTask = null,
  steerMode = 'append',
  onSteerModeChange,
  onClearTarget,
  onFocusChange,
  defaultExecutor,
  executors,
  approvalPolicy,
  sending,
  onSubmit,
  onQuickSetting,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [attachments, setAttachments] = useState<LocalAttachmentItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [openRuntimeMenu, setOpenRuntimeMenu] = useState(false);
  const [notice, setNotice] = useState('');

  const sortedExecutors = useMemo(
    () =>
      [...executors].sort((a, b) => {
        const rank = (x: ExecutorHealthItem) => (x.id === 'builtin' ? 2 : x.ok ? 0 : 1);
        return rank(a) - rank(b);
      }),
    [executors],
  );

  const currentPolicy = POLICY_OPTIONS.find((p) => p.id === approvalPolicy) ?? POLICY_OPTIONS[1]!;

  // Keyboard-triggered inline completions for @project, #task, /command
  const completion = useMemo(() => {
    const m = /(?:^|\s)([@#/])([^\s]*)$/.exec(draft);
    if (!m) return null;
    const trigger = m[1]!;
    const q = (m[2] ?? '').toLowerCase();
    if (trigger === '@') {
      const items = projects
        .filter((p) => p.name.toLowerCase().includes(q))
        .slice(0, 5)
        .map((p) => ({ value: `@${p.name}`, label: p.name, sub: p.workspacePaths[0]?.path ?? '项目' }));
      return items.length > 0 ? { trigger, items } : null;
    }
    if (trigger === '#') {
      const items = tasks
        .filter((t) => t.title.toLowerCase().includes(q) || t.id.toLowerCase().includes(q))
        .slice(0, 5)
        .map((t) => ({ value: `#${t.id}`, label: t.title, sub: t.id }));
      return items.length > 0 ? { trigger, items } : null;
    }
    const items = SLASH_COMMANDS
      .filter((c) => c.token.slice(1).includes(q))
      .map((c) => ({ value: c.token, label: c.token, sub: c.desc }));
    return items.length > 0 ? { trigger, items } : null;
  }, [draft, projects, tasks]);

  const applyCompletion = (val: string) => {
    const next = draft.replace(/([@#/][^\s]*)$/, `${val} `);
    onDraftChange(next);
    textareaRef.current?.focus();
  };

  const flashNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((cur) => (cur === msg ? '' : cur)), 2400);
  };

  const handleFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    setUploading(true);
    try {
      for (const file of list) {
        const { attachment } = await pegasApi.uploadAttachment(file);
        const previewUrl = file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined;
        setAttachments((prev) => [...prev, { attachment, previewUrl }]);
      }
    } catch (err) {
      flashNotice(err instanceof Error ? err.message : '附件上传失败');
    } finally {
      setUploading(false);
    }
  };

  const triggerSend = () => {
    const text = draft.trim();
    if ((!text && attachments.length === 0) || uploading) return;
    const sentAtts = attachments.map((a) => a.attachment);
    onDraftChange('');
    setAttachments([]);
    setOpenRuntimeMenu(false);
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    onSubmit(text, sentAtts);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      triggerSend();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData.items);
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void handleFiles(files);
    }
  };

  const canSend = !uploading && (Boolean(draft.trim()) || attachments.length > 0);

  return (
    <div
      className="px-4 sm:px-6 pb-4 pt-2 shrink-0"
      style={{ background: 'var(--bg)' }}
      onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer.files?.length) void handleFiles(e.dataTransfer.files);
      }}
    >
      <div className="max-w-[740px] mx-auto relative">
        {/* Inline @/#// completion popup */}
        {completion && (
          <div
            className="absolute bottom-full left-0 mb-2 w-80 max-w-full rounded-[16px] p-1.5 z-30 space-y-0.5"
            style={{ background: 'var(--bg-surface)', boxShadow: 'var(--shadow-sheet)' }}
          >
            {completion.items.map((it) => (
              <button
                key={it.value}
                type="button"
                onClick={() => applyCompletion(it.value)}
                className="w-full px-3 py-2 rounded-[10px] hover-soft flex items-center justify-between gap-2 text-left tr-fast"
              >
                <span className="t-sm font-medium truncate" style={{ color: 'var(--ink)' }}>{it.label}</span>
                <span className="t-sm truncate" style={{ color: 'var(--ink-3)' }}>{it.sub}</span>
              </button>
            ))}
          </div>
        )}

        {/* Merged Runtime Switcher Popover (Executor + Approval Policy) */}
        {openRuntimeMenu && (
          <div
            className="absolute bottom-full left-10 mb-2 w-80 max-w-[calc(100vw-32px)] rounded-[18px] p-3 z-30 space-y-3"
            style={{ background: 'var(--bg-surface)', boxShadow: 'var(--shadow-sheet)' }}
          >
            <div className="space-y-1">
              <div className="px-2 t-sm font-medium" style={{ color: 'var(--ink-3)' }}>默认执行器</div>
              <div className="grid grid-cols-2 gap-1">
                {sortedExecutors.map((ex) => {
                  const active = defaultExecutor === ex.id;
                  return (
                    <button
                      key={ex.id}
                      type="button"
                      onClick={() => void onQuickSetting({ defaultExecutor: ex.id }).then(() => flashNotice(`已切至 ${ex.id}`))}
                      className="px-2.5 py-1.5 rounded-[10px] flex items-center justify-between gap-1.5 t-sm tr-fast"
                      style={{
                        background: active ? 'var(--brand-soft)' : 'var(--bg-soft)',
                        color: active ? 'var(--brand)' : 'var(--ink)',
                      }}
                    >
                      <span className="t-mono truncate flex items-center gap-1.5">
                        <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: ex.ok ? 'var(--ok)' : 'var(--border-strong)' }} />
                        {ex.id}
                      </span>
                      {active && <Check size={13} strokeWidth={2} />}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
              <div className="px-2 t-sm font-medium" style={{ color: 'var(--ink-3)' }}>权限策略档位</div>
              {POLICY_OPTIONS.map((opt) => {
                const active = approvalPolicy === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setOpenRuntimeMenu(false);
                      void onQuickSetting({ approvalPolicy: opt.id }).then(() => flashNotice(`权限档位：${opt.label}`));
                    }}
                    className="w-full px-2.5 py-1.5 rounded-[10px] text-left tr-fast hover-soft"
                    style={active ? { background: 'var(--brand-soft)' } : undefined}
                  >
                    <div className="flex items-center justify-between t-sm font-medium" style={{ color: active ? 'var(--brand)' : 'var(--ink)' }}>
                      <span>{opt.label}</span>
                      {active && <Check size={13} strokeWidth={2} />}
                    </div>
                    <div className="t-sm" style={{ color: 'var(--ink-3)' }}>{opt.desc}</div>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Floating Island Composer */}
        <div
          className="rounded-[22px] p-2.5 space-y-2 tr-fast"
          style={{
            background: 'var(--bg-surface)',
            boxShadow: dragOver ? '0 0 0 2px var(--brand), var(--shadow-composer)' : 'var(--shadow-composer)',
          }}
        >
          {targetTask && (
            <ComposerTargetChip
              targetTask={targetTask}
              steerMode={steerMode}
              hasAttachments={attachments.length > 0}
              onSteerModeChange={onSteerModeChange}
              onClearTarget={onClearTarget}
            />
          )}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-2 px-1.5 pt-0.5">
              {attachments.map((item) => (
                <div key={item.attachment.id} className="inline-flex items-center gap-2 pl-2 pr-2 py-1 rounded-full studio-well t-sm">
                  {item.previewUrl ? (
                    <img src={item.previewUrl} alt={item.attachment.originalName} className="w-5 h-5 rounded-full object-cover" />
                  ) : (
                    <Paperclip size={13} strokeWidth={1.6} style={{ color: 'var(--ink-3)' }} />
                  )}
                  <span className="max-w-[160px] truncate" style={{ color: 'var(--ink)' }}>{item.attachment.originalName}</span>
                  <button
                    type="button"
                    aria-label={`移除 ${item.attachment.originalName}`}
                    onClick={() => setAttachments((prev) => prev.filter((x) => x.attachment.id !== item.attachment.id))}
                    className="p-0.5 rounded-full hover-soft"
                    style={{ color: 'var(--ink-3)' }}
                  >
                    <X size={13} strokeWidth={1.6} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(e) => {
              onDraftChange(e.target.value);
              e.target.style.height = 'auto';
              e.target.style.height = `${Math.min(e.target.scrollHeight, 168)}px`;
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onFocus={() => onFocusChange?.(true)}
            onBlur={() => onFocusChange?.(false)}
            placeholder={dragOver ? '松开即可上传附件（图片 / PDF / Office / 代码）...' : '随便说点什么，或者直接交给 Pegas 处理...'}
            className="w-full resize-none bg-transparent px-2.5 pt-1 pb-0.5 t-body focus:outline-none"
            style={{ color: 'var(--ink)' }}
          />

          {/* Strictly 3 Quiet Controls: (+) Attach, Merged Runtime Pill, Circular Send */}
          <div className="flex items-center justify-between gap-2 px-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={ACCEPT_FILES}
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) void handleFiles(e.target.files);
                  e.target.value = '';
                }}
              />
              <button
                type="button"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                aria-label="添加附件或粘贴截图"
                title="上传图片、PDF、Office 或代码文件（也支持拖拽与 Cmd+V）"
                className="w-8 h-8 rounded-full flex items-center justify-center hover-soft tr-fast tactile shrink-0"
                style={{ color: 'var(--ink-2)' }}
              >
                <Plus size={17} strokeWidth={1.7} />
              </button>

              <button
                type="button"
                onClick={() => setOpenRuntimeMenu((v) => !v)}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full hover-soft t-sm tr-fast tactile truncate"
                style={{ color: 'var(--ink-2)' }}
              >
                <SlidersHorizontal size={13} strokeWidth={1.6} />
                <span className="t-mono">{defaultExecutor}</span>
                <span>·</span>
                <span>{currentPolicy.label}</span>
              </button>

              {notice && <span className="t-sm truncate" style={{ color: 'var(--ok)' }}>{notice}</span>}
            </div>

            <button
              type="button"
              disabled={!canSend}
              onClick={triggerSend}
              aria-label={sending ? '正在发送' : '发送消息'}
              className="w-8 h-8 rounded-full btn-ink flex items-center justify-center disabled:opacity-35 shrink-0 tr-fast"
            >
              <ArrowUp size={16} strokeWidth={2} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

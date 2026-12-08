import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Plus, ArrowUp, SlidersHorizontal, X, Paperclip } from 'lucide-react';
import { ComposerRuntimeMenu, policyLabel } from './studio/ComposerRuntimeMenu.js';
import { ComposerTargetChip } from './studio/ComposerTargetChip.js';
import { ComposerProjectPill } from './studio/ComposerProjectPill.js';
import { ComposerDirectoryPill } from './studio/ComposerDirectoryPill.js';
import { consumeComposerEnter } from './studio/composer-keyboard.js';
import type { ComposerRecovery } from './studio/conversation-send.js';
import type { Project, Task } from '@pegas/contracts';
import { pegasApi, type ApprovalPolicy, type UploadedAttachment } from '../api/client.js';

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
  routingV3?: boolean;
  approvalPolicy: ApprovalPolicy;
  sending: boolean;
  deliveryNotice?: string;
  onSubmit: (text: string, attachments: UploadedAttachment[], mode?: 'append', recovery?: ComposerRecovery, workspaceDir?: string | null, planMode?: true) => void;
  onQuickSetting: (patch: { approvalPolicy: ApprovalPolicy }) => Promise<void>;
}

const ACCEPT_FILES = '.png,.jpg,.jpeg,.webp,.gif,.pdf,.docx,.xlsx,.pptx,.doc,.xls,.ppt,.txt,.md,.json,.csv,.yaml,.yml,.ts,.tsx,.js,.jsx,.py,.go,.rs,.sql,.log';

const SLASH_COMMANDS = [
  { token: '/tasks', desc: '查看当前后台任务状态' },
  { token: '/waiting', desc: '查看待审批、待续跑、定时与待发队列' },
  { token: '/stop', desc: '中止当前活跃任务' },
];

export const ComposerBar: React.FC<ComposerBarProps> = ({
  draft, onDraftChange, projects, tasks, targetTask = null, steerMode = 'append',
  onSteerModeChange, onClearTarget, onFocusChange, routingV3 = false, approvalPolicy,
  sending, deliveryNotice, onSubmit, onQuickSetting,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const runtimeMenuRef = useRef<HTMLDivElement | null>(null);
  const runtimeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const inputId = useId();
  const composing = useRef(false);
  const draftVersion = useRef(0);
  const [attachments, setAttachments] = useState<LocalAttachmentItem[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [openRuntimeMenu, setOpenRuntimeMenu] = useState(false);
  const [lockedProjectId, setLockedProjectId] = useState<string | null>(null);
  const [workspaceDir, setWorkspaceDir] = useState<string | null>(null);
  const [planMode, setPlanMode] = useState(false);
  const [notice, setNotice] = useState('');
  const savingPolicy = useRef(false);
  const [policySave, setPolicySave] = useState<'saving' | 'failed' | null>(null);

  useLayoutEffect(() => {
    const input = textareaRef.current;
    if (input) {
      input.style.height = 'auto';
      input.style.height = `${Math.min(input.scrollHeight, 168)}px`;
    }
  }, [draft]);

  useEffect(() => {
    if (!openRuntimeMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (runtimeMenuRef.current?.contains(target) || runtimeTriggerRef.current?.contains(target))) return;
      setOpenRuntimeMenu(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpenRuntimeMenu(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [openRuntimeMenu]);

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
    draftVersion.current++;
    const next = draft.replace(/([@#/][^\s]*)$/, `${val} `);
    onDraftChange(next);
    textareaRef.current?.focus();
  };

  const flashNotice = (msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((cur) => (cur === msg ? '' : cur)), 2400);
  };

  const selectPolicy = async (id: ApprovalPolicy, label: string) => {
    if (savingPolicy.current) return;
    savingPolicy.current = true;
    setPolicySave('saving');
    setOpenRuntimeMenu(false);
    try {
      await onQuickSetting({ approvalPolicy: id });
      setPolicySave(null);
      flashNotice(`权限档位：${label}`);
    } catch {
      setPolicySave('failed');
    } finally {
      savingPolicy.current = false;
    }
  };

  const handleFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    draftVersion.current++;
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

  const triggerSend = (mode?: 'append') => {
    const rawText = draft.trim();
    const lockedProj = !targetTask && lockedProjectId ? projects.find((p) => p.id === lockedProjectId) : null;
    const isControlCmd = rawText.startsWith('/');
    const text = lockedProj && rawText && !isControlCmd && !rawText.startsWith(`@${lockedProj.name}`)
      ? `@${lockedProj.name} ${rawText}`
      : rawText;
    if ((!text && attachments.length === 0) || uploading || composing.current || savingPolicy.current || policySave) return;
    const sentAtts = attachments.map((a) => a.attachment);
    const sentDir = !targetTask && !lockedProj ? workspaceDir : null;
    const version = ++draftVersion.current;
    onDraftChange('');
    setAttachments([]);
    if (sentDir) setWorkspaceDir(null);
    setOpenRuntimeMenu(false);
    onSubmit(text, sentAtts, mode, {
      restore: () => {
        if (draftVersion.current !== version) return undefined;
        setAttachments(attachments);
        if (sentDir) setWorkspaceDir(sentDir);
        return draft;
      },
      clearIfUntouched: () => {
        if (draftVersion.current !== version) return false;
        setAttachments([]);
        return true;
      },
    }, sentDir, !targetTask && planMode ? true : undefined);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const append = routingV3 && targetTask?.status === 'running' && e.shiftKey && (e.metaKey || e.ctrlKey);
    if (!consumeComposerEnter(e, composing.current, append)) return;
    if (append) triggerSend('append');
    else e.currentTarget.form?.requestSubmit();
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

  const canSend = !uploading && policySave === null && (Boolean(draft.trim()) || attachments.length > 0);
  const policyStatus = policySave === 'saving' ? '正在保存权限档位…'
    : policySave === 'failed' ? '权限档位保存失败。请重新选择后再发送。' : '';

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
        {openRuntimeMenu && (
          <div ref={runtimeMenuRef}>
            <ComposerRuntimeMenu
              routingV3={routingV3} approvalPolicy={approvalPolicy}
              onSelectPolicy={(id, label) => void selectPolicy(id, label)}
            />
          </div>
        )}

        <form
          className="rounded-[22px] p-2.5 space-y-2 tr-fast focus-within:ring-1 focus-within:ring-[var(--border-strong)]"
          onSubmit={(event) => { event.preventDefault(); triggerSend(); }}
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
                    onClick={() => {
                      draftVersion.current++;
                      setAttachments((prev) => prev.filter((x) => x.attachment.id !== item.attachment.id));
                    }}
                    className="p-0.5 rounded-full hover-soft"
                    style={{ color: 'var(--ink-3)' }}
                  >
                    <X size={13} strokeWidth={1.6} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <label className="sr-only" htmlFor={inputId}>对话输入</label>
          <textarea
            id={inputId}
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(e) => {
              draftVersion.current++;
              onDraftChange(e.target.value);
            }}
            onCompositionStart={() => {
              composing.current = true;
              draftVersion.current++;
            }}
            onCompositionEnd={() => { composing.current = false; }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onFocus={() => onFocusChange?.(true)}
            onBlur={() => {
              composing.current = false;
              onFocusChange?.(false);
            }}
            placeholder={dragOver ? '松开即可上传附件（图片 / PDF / Office / 代码）...' : '随便说点什么，或者直接交给 Pegas 处理...'}
            className="w-full resize-none bg-transparent px-2.5 pt-1 pb-0.5 t-body outline-none focus:outline-none focus-visible:outline-none"
            style={{ color: 'var(--ink)' }}
          />

          <div className="flex items-center justify-between gap-2 px-1">
            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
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
                ref={runtimeTriggerRef}
                type="button"
                disabled={policySave === 'saving'}
                aria-expanded={openRuntimeMenu}
                onClick={() => setOpenRuntimeMenu((v) => !v)}
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full hover-soft t-sm tr-fast tactile truncate"
                style={{ color: 'var(--ink-2)' }}
              >
                <SlidersHorizontal size={13} strokeWidth={1.6} />
                <span>{policyLabel(approvalPolicy)}</span>
              </button>
              {routingV3 && !targetTask && <button type="button" className="btn-sec px-2 t-sm" aria-pressed={planMode} onClick={() => setPlanMode(v => !v)}>{planMode ? '✓ 仅出方案' : '仅出方案'}</button>}
              {!targetTask && <ComposerProjectPill projects={projects} lockedProjectId={lockedProjectId} onChange={(id) => { setLockedProjectId(id); if (id) setWorkspaceDir(null); }} />}
              {!targetTask && <ComposerDirectoryPill workspaceDir={workspaceDir} onChange={(dir) => { setWorkspaceDir(dir); if (dir) setLockedProjectId(null); }} />}
              {notice && <span className="t-sm truncate" style={{ color: 'var(--ok)' }}>{notice}</span>}
            </div>

            <button
              type="submit"
              disabled={!canSend}
              aria-label={sending ? '正在发送' : '发送消息'}
              className="w-8 h-8 rounded-full btn-ink flex items-center justify-center disabled:opacity-35 shrink-0 tr-fast"
            >
              <ArrowUp size={16} strokeWidth={2} />
            </button>
          </div>
          <p role="status" className={policyStatus ? 'px-1 t-sm text-[var(--ink-2)]' : 'sr-only'}>{policyStatus}</p>
          {deliveryNotice && <p role="status" className="px-1 t-sm text-[var(--ink-2)]">{deliveryNotice}</p>}
        </form>
      </div>
    </div>
  );
};

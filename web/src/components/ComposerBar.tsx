import React, { useRef, useState } from 'react';
import { pegasApi, type ApprovalPolicy, type ExecutorHealthItem, type UploadedAttachment } from '../api/client.js';

export interface LocalAttachmentItem {
  attachment: UploadedAttachment;
  previewUrl?: string;
}

export interface ComposerBarProps {
  draft: string;
  onDraftChange: (v: string) => void;
  mode: 'auto' | 'chat' | 'task';
  onModeChange: (m: 'auto' | 'chat' | 'task') => void;
  defaultExecutor: string;
  executors: ExecutorHealthItem[];
  approvalPolicy: ApprovalPolicy;
  sending: boolean;
  onSubmit: (text: string, attachments: UploadedAttachment[]) => void;
  onQuickSetting: (patch: { defaultExecutor?: string; approvalPolicy?: ApprovalPolicy }) => Promise<void>;
}

const ACCEPT_FILES = '.png,.jpg,.jpeg,.webp,.gif,.pdf,.docx,.xlsx,.pptx,.doc,.xls,.ppt,.txt,.md,.json,.csv,.yaml,.yml,.ts,.tsx,.js,.jsx,.py,.go,.rs,.sql,.log';

const POLICY_OPTIONS: Array<{ id: ApprovalPolicy; label: string; desc: string }> = [
  { id: 'read_only', label: '只读探索', desc: '仅允许读取与搜索，修改类操作拦截' },
  { id: 'ask', label: '常规审批', desc: '工作区常规编辑放行，高危/越界弹审批卡' },
  { id: 'workspace_auto', label: '工作区自动', desc: '主工作区内全自动执行，免弹窗' },
];

export const ComposerBar: React.FC<ComposerBarProps> = ({
  draft,
  onDraftChange,
  mode,
  onModeChange,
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
  const [openMenu, setOpenMenu] = useState<'exec' | 'policy' | null>(null);
  const [notice, setNotice] = useState('');

  const sortedExecutors = [...executors].sort((a, b) => {
    const rank = (x: ExecutorHealthItem) => (x.id === 'builtin' ? 2 : x.ok ? 0 : 1);
    return rank(a) - rank(b);
  });

  const currentPolicy = POLICY_OPTIONS.find((p) => p.id === approvalPolicy) ?? POLICY_OPTIONS[1]!;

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
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    onSubmit(text, sentAtts);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      triggerSend();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData.items);
    const imageFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void handleFiles(imageFiles);
    }
  };

  const insertToken = (prefix: '@' | '#') => {
    const next = `${draft}${draft.endsWith(' ') || !draft ? '' : ' '}${prefix}`;
    onDraftChange(next);
    textareaRef.current?.focus();
  };

  return (
    <div
      className="border-t border-slate-200/80 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur px-4 py-3"
      onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        if (e.dataTransfer.files?.length) void handleFiles(e.dataTransfer.files);
      }}
    >
      <div className="max-w-3xl mx-auto space-y-2">
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {attachments.map((item) => (
              <div key={item.attachment.id} className="inline-flex items-center gap-2 pl-1.5 pr-2 py-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 text-[11px]">
                {item.previewUrl ? (
                  <img src={item.previewUrl} alt={item.attachment.originalName} className="w-7 h-7 rounded-lg object-cover" />
                ) : (
                  <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-300 font-mono text-[10px]">
                    {item.attachment.originalName.split('.').pop()?.toUpperCase() ?? 'FILE'}
                  </span>
                )}
                <span className="max-w-[160px] truncate text-slate-700 dark:text-slate-200">{item.attachment.originalName}</span>
                <button
                  type="button"
                  onClick={() => setAttachments((prev) => prev.filter((x) => x.attachment.id !== item.attachment.id))}
                  className="text-slate-400 hover:text-rose-500"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}

        <div className={`rounded-2xl border transition bg-slate-50/70 dark:bg-slate-950/70 ${dragOver ? 'border-indigo-500 ring-2 ring-indigo-500/20' : 'border-slate-200 dark:border-slate-800 focus-within:border-slate-400 dark:focus-within:border-slate-600'}`}>
          <textarea
            ref={textareaRef}
            rows={1}
            value={draft}
            onChange={(e) => {
              onDraftChange(e.target.value);
              e.target.style.height = 'auto';
              e.target.style.height = `${Math.min(e.target.scrollHeight, 160)}px`;
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={dragOver ? '松开鼠标即可上传附件（图片 / PDF / Office / 代码）...' : '输入问题或需求，支持粘贴截图 (Cmd+V) 或拖入文件 · Enter 发送 / Shift+Enter 换行'}
            className="w-full resize-none bg-transparent px-3.5 pt-2.5 pb-1.5 text-[13px] leading-relaxed focus:outline-none placeholder:text-slate-400"
          />

          <div className="px-2.5 pb-2 pt-1 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex flex-wrap items-center gap-1.5 relative">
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
                title="上传图片、PDF、Office 文档 (docx/xlsx/pptx) 或代码文件"
                className="px-2 py-1 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200/70 dark:hover:bg-slate-800 transition"
              >
                {uploading ? '上传中…' : '📎 附件'}
              </button>
              <button type="button" onClick={() => insertToken('@')} className="px-2 py-1 rounded-lg text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800">@项目</button>
              <button type="button" onClick={() => insertToken('#')} className="px-2 py-1 rounded-lg text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-800">#任务</button>

              <div className="relative">
                <button
                  type="button"
                  onClick={() => setOpenMenu(openMenu === 'exec' ? null : 'exec')}
                  className="px-2 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-mono hover:border-indigo-400 transition"
                >
                  ⚙ {defaultExecutor} ▾
                </button>
                {openMenu === 'exec' && (
                  <div className="absolute bottom-full left-0 mb-1.5 w-52 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-lg p-1.5 z-30 space-y-0.5">
                    <div className="px-2 py-1 text-[10px] text-slate-400">快捷切换默认执行器（全局生效）</div>
                    {sortedExecutors.map((ex) => (
                      <button
                        key={ex.id}
                        type="button"
                        onClick={() => {
                          setOpenMenu(null);
                          void onQuickSetting({ defaultExecutor: ex.id }).then(() => flashNotice(`默认执行器已切换为 ${ex.id}`));
                        }}
                        className={`w-full text-left px-2 py-1.5 rounded-lg flex items-center justify-between text-xs hover:bg-slate-100 dark:hover:bg-slate-800 ${defaultExecutor === ex.id ? 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 font-medium' : ''}`}
                      >
                        <span className="font-mono flex items-center gap-1.5">
                          <span className={`w-1.5 h-1.5 rounded-full ${ex.ok ? 'bg-emerald-500' : 'bg-slate-300'}`} />
                          {ex.id}
                          {ex.id === 'builtin' && <span className="text-[10px] font-sans text-slate-400">内置兜底</span>}
                        </span>
                        {defaultExecutor === ex.id && <span className="text-[10px]">✓</span>}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="relative">
                <button
                  type="button"
                  onClick={() => setOpenMenu(openMenu === 'policy' ? null : 'policy')}
                  className="px-2 py-1 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-indigo-400 transition"
                >
                  🛡 {currentPolicy.label} ▾
                </button>
                {openMenu === 'policy' && (
                  <div className="absolute bottom-full left-0 mb-1.5 w-64 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-lg p-1.5 z-30 space-y-0.5">
                    <div className="px-2 py-1 text-[10px] text-slate-400">权限审批策略（全局生效）</div>
                    {POLICY_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => {
                          setOpenMenu(null);
                          void onQuickSetting({ approvalPolicy: opt.id }).then(() => flashNotice(`权限策略已切换为「${opt.label}」`));
                        }}
                        className={`w-full text-left px-2 py-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 ${approvalPolicy === opt.id ? 'bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300' : ''}`}
                      >
                        <div className="flex items-center justify-between font-medium text-xs">
                          <span>{opt.label}</span>
                          {approvalPolicy === opt.id && <span className="text-[10px]">✓</span>}
                        </div>
                        <div className="text-[10px] text-slate-400 mt-0.5">{opt.desc}</div>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {notice && <span className="text-[11px] text-emerald-600 dark:text-emerald-400 ml-1">{notice}</span>}
            </div>

            <div className="flex items-center gap-1.5">
              <div className="inline-flex rounded-lg bg-slate-200/70 dark:bg-slate-800 p-0.5">
                {([['auto', '自动'], ['chat', '问答'], ['task', '任务']] as const).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => onModeChange(m)}
                    className={`px-2 py-0.5 rounded-md transition ${mode === m ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm font-medium' : 'text-slate-500 hover:text-slate-700'}`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                disabled={uploading || (!draft.trim() && attachments.length === 0)}
                onClick={triggerSend}
                className="px-3.5 py-1 rounded-xl bg-slate-900 dark:bg-indigo-500 text-white font-medium hover:opacity-90 disabled:opacity-40 transition"
              >
                {sending ? '处理中' : '发送'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

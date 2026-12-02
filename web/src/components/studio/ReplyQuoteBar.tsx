import React from 'react';
import { CornerUpLeft } from 'lucide-react';
import type { FeedReplyRef } from './conversation-feed.js';

export interface ReplyQuoteBarProps {
  replyTo?: FeedReplyRef;
  onJumpToKey?: (targetKey: string) => void;
}

export const ReplyQuoteBar: React.FC<ReplyQuoteBarProps> = ({ replyTo, onJumpToKey }) => {
  if (!replyTo) return null;

  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onJumpToKey?.(replyTo.targetKey);
      }}
      className="max-w-full inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-left tr-fast hover-soft"
      style={{ background: 'var(--bg-soft)', color: 'var(--ink-3)', fontSize: '12px' }}
      title={`定位到所引用的消息：${replyTo.preview}`}
    >
      <CornerUpLeft size={12} strokeWidth={1.7} className="shrink-0" />
      <span className="truncate">
        {replyTo.taskTitle ? `${replyTo.taskTitle} · ` : ''}
        {replyTo.label}「{replyTo.preview}」
      </span>
    </button>
  );
};

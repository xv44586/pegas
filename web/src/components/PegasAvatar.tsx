import React from 'react';

export interface PegasAvatarProps {
  size?: number;
  variant?: 'auto' | 'transparent';
  className?: string;
}

/**
 * Yakul mascot avatar for Pegas.
 * In `auto` mode, CSS switches between light and dark artwork via `[data-theme="dark"]`
 * without requiring React theme prop drilling or causing hydration flicker.
 */
export const PegasAvatar: React.FC<PegasAvatarProps> = ({
  size = 24,
  variant = 'auto',
  className = '',
}) => {
  const style: React.CSSProperties = { width: size, height: size };

  if (variant === 'transparent') {
    return (
      <img
        src="/pegas-avatar-transparent-128.png"
        alt="Pegas"
        width={size}
        height={size}
        style={style}
        className={`shrink-0 object-contain select-none ${className}`}
        draggable={false}
      />
    );
  }

  return (
    <span
      style={style}
      className={`relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[8px] select-none ${className}`}
    >
      <img
        src="/pegas-avatar-light-128.png"
        alt="Pegas"
        width={size}
        height={size}
        className="pegas-avatar-light w-full h-full object-cover"
        draggable={false}
      />
      <img
        src="/pegas-avatar-dark-128.png"
        alt="Pegas"
        width={size}
        height={size}
        className="pegas-avatar-dark w-full h-full object-cover"
        draggable={false}
      />
    </span>
  );
};

import { useEffect, useState } from 'react';

export function useRailCollapse() {
  const [collapsed, setCollapsed] = useState(() => typeof window !== 'undefined' && window.innerWidth < 768);
  useEffect(() => {
    const media = window.matchMedia('(max-width: 767px)');
    const adapt = (event: MediaQueryListEvent) => { if (event.matches) setCollapsed(true); };
    media.addEventListener('change', adapt);
    return () => media.removeEventListener('change', adapt);
  }, []);
  return [collapsed, setCollapsed] as const;
}

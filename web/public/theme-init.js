(() => {
  let preference;
  try {
    preference = localStorage.getItem('pegas_color_scheme');
  } catch {
    // Use the system scheme when storage is unavailable.
  }

  if (preference === 'light' || preference === 'dark') {
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) meta.content = preference;
    document.documentElement.dataset.theme = preference;
    return;
  }

  const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = systemDark ? 'dark' : 'light';
})();

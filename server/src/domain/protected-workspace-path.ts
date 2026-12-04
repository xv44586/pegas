const protectedNames = new Set([
  '.git', '.pegas', '.pi', '.ssh', '.gnupg', '.netrc', '_netrc', '.npmrc', '.pypirc', '.git-credentials', '.gitconfig',
  '.aws', '.azure', '.kube', '.docker', '.oci', 'application_default_credentials.json',
]);

export function protectedName(name: string): boolean {
  const key = name.toLowerCase();
  return protectedNames.has(key) || key.startsWith('.pegas-edit-') || (key.startsWith('.env') && key !== '.env.example')
    || /\.(?:pem|key|p12|pfx|tfstate)(?:\.backup)?$/.test(key) || /^client_secret[^/]*\.json$/.test(key);
}

export function protectedWorkspacePath(segments: string[]): boolean {
  return segments.some((segment, index) => {
    const name = segment.toLowerCase();
    const parent = segments[index - 1]?.toLowerCase();
    return protectedName(name) || (name === 'gcloud' && parent === '.config') || (name === 'keychains' && parent === 'library');
  });
}

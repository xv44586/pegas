import { pegasHomeDir } from '../config.js';
import { PlaywrightRuntime } from './playwright-runtime.js';

try {
  await new PlaywrightRuntime(pegasHomeDir(process.env)).install();
  console.log('Pegas Chromium runtime is ready.');
} catch {
  console.error('Pegas could not install Chromium. Check network access and retry.');
  process.exitCode = 1;
}

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HttpError } from '../domain/errors.js';

export async function openWorkspaceInEditor(root: string) {
  try {
    if (process.platform === 'darwin') await promisify(execFile)('/usr/bin/open', ['-b', 'com.microsoft.VSCode', root]);
    else if (process.platform === 'win32') await promisify(execFile)('explorer.exe', ['vscode://file/' + root.split('\\').map(encodeURIComponent).join('/')]);
    else await promisify(execFile)('xdg-open', ['vscode://file' + root.split('/').map(encodeURIComponent).join('/')]);
  } catch { throw new HttpError(503, 'editor_unavailable', '未能打开 VS Code，请检查本机编辑器安装。'); }
}

export interface DesktopActivity {
  runningTasks: number;
  pendingApprovals: number;
  cuaOccupied: boolean;
}

export type CuaSetupStatus =
  | { state: 'missing' | 'untrusted' | 'incompatible' | 'unreachable' }
  | { state: 'unknown'; version: string }
  | { state: 'missing_permissions' | 'granted'; version: string; accessibility: boolean; screenRecording: boolean };

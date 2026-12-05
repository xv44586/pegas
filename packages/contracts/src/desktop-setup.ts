export interface DesktopActivity {
  runningTasks: number;
  pendingApprovals: number;
  cuaOccupied: boolean;
}

export const CUA_DRIVER_VERSION = '0.67.0';
export const CUA_DRIVER_APP = 'CuaDriver.app';
export const CUA_DRIVER_BUNDLE_ID = 'com.trycua.driver';
export const CUA_DRIVER_SIGNING_REQUIREMENT = `-R=identifier "${CUA_DRIVER_BUNDLE_ID}" and anchor apple generic and certificate leaf[subject.OU] = "YCK386LBJ7"`;

export type CuaSetupStatus =
  | { state: 'missing' | 'untrusted' | 'incompatible' | 'unreachable' }
  | { state: 'unknown'; version: string }
  | { state: 'missing_permissions' | 'granted'; version: string; accessibility: boolean; screenRecording: boolean };

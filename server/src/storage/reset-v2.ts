import { lstatSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LocalBridgeServer } from '../bridge/local-bridge.js';
import { getBridgeAddress } from '../bridge/transport.js';
import { inspectPegasDatabase } from './db.js';

const sidecarSuffixes = ['-wal', '-shm', '-journal'];

function requireV2(database: DatabaseSync): void {
  if (inspectPegasDatabase(database).lineage !== 'v2') {
    throw new Error('Only a recognized Pegas V2 database can be reset.');
  }
}

export async function resetV2Database(home: string): Promise<void> {
  const databasePath = resolve(home, 'pegas.sqlite');
  if (!lstatSync(home, { throwIfNoEntry: false })) return;

  const bridge = new LocalBridgeServer(getBridgeAddress(home), join(home, 'tmp'));
  await bridge.start();
  try {
    for (const name of ['.upgrade.lock', '.staged-release']) {
      if (lstatSync(join(home, 'runtime', name), { throwIfNoEntry: false })) {
        throw new Error('Complete upgrade recovery before resetting the V2 database.');
      }
    }
    const original = lstatSync(databasePath, { throwIfNoEntry: false });
    const sidecars = sidecarSuffixes.map((suffix) => databasePath + suffix);
    const existingSidecars = sidecars.filter((path) => {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw new Error(`Refusing a non-regular SQLite sidecar: ${path}`);
      return stat !== undefined;
    });
    if (!original) {
      if (existingSidecars.length) throw new Error('SQLite sidecars exist without their database. Inspect the files before continuing.');
      return;
    }
    if (!original.isFile()) throw new Error(`Refusing a non-regular SQLite database: ${databasePath}`);

    const inspection = new DatabaseSync(databasePath, { readOnly: true });
    try {
      requireV2(inspection);
    } finally {
      inspection.close();
    }

    const remove = () => {
      if (sidecars.some((path) => lstatSync(path, { throwIfNoEntry: false }))) {
        throw new Error('SQLite sidecars remain after preparing the V2 database. No database was removed.');
      }
      const current = lstatSync(databasePath);
      if (!current.isFile() || original.dev !== current.dev || original.ino !== current.ino) {
        throw new Error('SQLite database identity changed during the reset.');
      }
      unlinkSync(databasePath);
    };
    const database = new DatabaseSync(databasePath);
    try {
      requireV2(database);
      if (database.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete') {
        throw new Error('Could not checkpoint the V2 database for reset.');
      }
      database.exec('BEGIN EXCLUSIVE');
      requireV2(database);
      if (process.platform !== 'win32') remove();
    } finally {
      database.close();
    }
    // Windows denies removal while a normal SQLite file handle is open.
    // The Local Bridge still owns the Pegas directory while Windows checks open file handles.
    if (process.platform === 'win32') remove();
  } finally {
    await bridge.close();
  }
}

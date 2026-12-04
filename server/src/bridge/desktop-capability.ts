import { createHash, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../domain/errors.js';

export const capabilityDigest = (value: string) => createHash('sha256').update(value).digest();

export function requireDesktopControl<T extends { digest: Buffer }>(control: T | undefined, key: unknown): T {
  if (!control || typeof key !== 'string' || !timingSafeEqual(capabilityDigest(key), control.digest)) {
    throw new HttpError(401, 'unauthorized', 'This operation requires the local desktop capability.');
  }
  return control;
}

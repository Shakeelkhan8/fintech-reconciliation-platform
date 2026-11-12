import { join } from 'node:path';

/** Content-addressed per tenant, so api and worker derive the same path from the DB row. */
export const storedFilePath = (uploadDir: string, tenantId: string, sha256: string): string =>
  join(uploadDir, tenantId, sha256);

export const uploadTmpDir = (uploadDir: string): string => join(uploadDir, 'tmp');

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The generated trees and results (`.gitignore`d). */
export const WORK = join(dirname(fileURLToPath(import.meta.url)), '..', '.work');

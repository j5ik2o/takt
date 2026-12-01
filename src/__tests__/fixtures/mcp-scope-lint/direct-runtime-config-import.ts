// 負例: runtime-provider/loader.ts と projectConfig.ts を直接 import する。
import { loadRuntimeProviderFileAt } from '../../../infra/config/runtime-provider/loader.js';
import { loadProjectConfig } from '../../../infra/config/project/projectConfig.js';

export function readRawRuntimeAndConfig(path: string, cwd: string): unknown {
  return { runtime: loadRuntimeProviderFileAt(path), project: loadProjectConfig(cwd) };
}

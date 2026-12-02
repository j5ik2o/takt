import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * `node:fs` と `node:fs/promises` の呼出しを、本物を呼びながら記録する。
 * `vi.mock` の factory から読むので、このモジュールは fs を import しない。
 */
export const fsProbe = new AsyncLocalStorage<string[]>();
export const fsListeners = new Set<(operation: string, target: unknown, args?: readonly unknown[], result?: unknown) => void>();

const OPERATIONS = [
  'access', 'accessSync', 'createReadStream', 'createWriteStream', 'exists', 'existsSync', 'fstat', 'fstatSync',
  'lstat', 'lstatSync', 'open', 'openSync', 'opendir', 'opendirSync', 'read', 'readSync', 'readFile', 'readFileSync',
  'readdir', 'readdirSync', 'readlink', 'readlinkSync', 'realpath', 'realpathSync', 'rename', 'renameSync', 'rm',
  'rmSync', 'stat', 'statSync', 'unlink', 'unlinkSync', 'writeFile', 'writeFileSync', 'write', 'writeSync',
] as const;

type Callable = (...args: unknown[]) => unknown;
type Module = Record<string, unknown>;

function record(operation: string, target: unknown, args?: readonly unknown[], result?: unknown): void {
  fsProbe.getStore()?.push(`${operation} ${typeof target === 'string' ? target : typeof target}`);
  for (const listener of fsListeners) listener(operation, target, args, result);
}

/** 開いたハンドル越しの読取りも数える。 */
function recordingHandle(handle: object): object {
  return new Proxy(handle, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        record(`handle.${String(property)}`, undefined);
        return (value as Callable).apply(target, args);
      };
    },
  });
}

export function recordingFs(actual: Module, promisesApi: boolean): Module {
  const wrapped: Module = { ...actual };
  for (const operation of OPERATIONS) {
    const original = actual[operation];
    if (typeof original !== 'function') continue;
    const replacement = (...args: unknown[]): unknown => {
      try {
        const result = (original as Callable)(...args);
        record(operation, args[0], args, result);
        return promisesApi && operation === 'open' ? (result as Promise<object>).then(recordingHandle) : result;
      } catch (error) {
        record(operation, args[0], args);
        throw error;
      }
    };
    // realpath.native などの付属の関数は、元のものを保つ。
    wrapped[operation] = Object.assign(replacement, original);
    const native = (original as { native?: Callable }).native;
    if (native !== undefined) {
      (wrapped[operation] as { native: Callable }).native = (...args: unknown[]) => {
        record(`${operation}.native`, args[0]);
        return native(...args);
      };
    }
  }
  if (!promisesApi && typeof actual.promises === 'object') wrapped.promises = recordingFs(actual.promises as Module, true);
  if (actual.default !== undefined) {
    wrapped.default = recordingFs({ ...(actual.default as Module), default: undefined }, promisesApi);
  }
  return wrapped;
}

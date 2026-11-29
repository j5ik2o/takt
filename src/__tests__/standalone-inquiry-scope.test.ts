import path from 'node:path';
import { describe, expect, it } from 'vitest';

type PathApi = Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>;
interface StandaloneInquiryScopeModule {
  isInsideDirectory(target: string, root: string, paths?: PathApi): boolean;
}

// The module is added by the #247 fix. A variable specifier lets the test type check pass before it exists.
const scopeModulePath: string = '../features/mcp/standaloneInquiryScope.js';

async function loadScopeModule(): Promise<StandaloneInquiryScopeModule> {
  return await import(/* @vite-ignore */ scopeModulePath) as StandaloneInquiryScopeModule;
}

describe('isInsideDirectory', () => {
  it.each([
    { target: '/work/root', root: '/work/root', inside: true, shape: 'the root itself' },
    { target: '/work/root/a/b', root: '/work/root', inside: true, shape: 'a descendant' },
    { target: '/work/root/..hidden', root: '/work/root', inside: true, shape: 'a child whose name starts with two dots' },
    { target: '/work', root: '/work/root', inside: false, shape: 'the parent' },
    { target: '/work/root-other', root: '/work/root', inside: false, shape: 'a sibling with the same prefix' },
  ])('judges POSIX paths: $shape', async ({ target, root, inside }) => {
    const { isInsideDirectory } = await loadScopeModule();

    expect(isInsideDirectory(target, root, path.posix)).toBe(inside);
  });

  it.each([
    { target: 'D:\\x', root: 'C:\\root', inside: false, shape: 'another drive' },
    { target: '\\\\host\\b\\x', root: '\\\\host\\a', inside: false, shape: 'another UNC share' },
    { target: '\\\\host\\a\\x', root: '\\\\host\\a', inside: true, shape: 'a descendant on the same UNC share' },
  ])('judges Windows paths: $shape', async ({ target, root, inside }) => {
    const { isInsideDirectory } = await loadScopeModule();

    expect(isInsideDirectory(target, root, path.win32)).toBe(inside);
  });
});

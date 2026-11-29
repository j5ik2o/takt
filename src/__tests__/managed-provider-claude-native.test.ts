import { describe, expect, it } from 'vitest';
import * as managedPackage from '../infra/managed-providers/package.js';

type NativeExecutableSelector = (
  platform: NodeJS.Platform, arch: string, glibcVersionRuntime: string | undefined,
) => string;

describe('managed Claude native CLI selection', () => {
  it('selects the native CLI the integrity check hashes for each platform', () => {
    // Read through a structural type so the type check does not depend on the export existing.
    const { claudeNativeExecutable } = managedPackage as unknown as { claudeNativeExecutable: NativeExecutableSelector };

    expect(claudeNativeExecutable('linux', 'x64', '2.39')).toBe('@anthropic-ai/claude-agent-sdk-linux-x64/claude');
    expect(claudeNativeExecutable('linux', 'x64', undefined)).toBe('@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude');
    expect(claudeNativeExecutable('darwin', 'arm64', undefined)).toBe('@anthropic-ai/claude-agent-sdk-darwin-arm64/claude');
    expect(claudeNativeExecutable('win32', 'x64', undefined)).toBe('@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe');
  });
});

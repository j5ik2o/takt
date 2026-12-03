/**
 * Tests for UI label loader utility (src/shared/i18n/index.ts)
 */

import { describe, it, expect } from 'vitest';
import { getLabel, getLabelObject } from '../shared/i18n/index.js';


describe('getLabel', () => {
  it.each(['syntax', 'tool', 'name', 'readFailed'])('resolves distinct Japanese and English skill error labels for %s', (code) => {
    const vars: Record<string, string> = code === 'tool'
      ? { tools: 'claude, codex, opencode' }
      : code === 'readFailed'
      ? { reference: 'codex:missing', paths: '/home/test/.agents/skills/missing/SKILL.md\n/home/test/.codex/skills/missing/SKILL.md' }
      : {};
    const labels = (['ja', 'en'] as const).map((lang) => getLabel(`tui.skills.${code}`, lang, vars));
    for (const label of labels) {
      expect(label.trim().length).toBeGreaterThan(0);
      for (const value of Object.values(vars)) expect(label).toContain(value);
      expect(label).not.toMatch(/\{(?:tools|reference|paths)\}/u);
    }
    expect(labels[0]).not.toBe(labels[1]);
  });

  it.each(['ja', 'en'] as const)('expands the manager, operation and result in every director result notice for %s', (lang) => {
    const values = { managerId: `manager-${'a'.repeat(64)}`, operationId: '11111111-1111-4111-8111-111111111111', message: 'saved result' };
    for (const key of ['director.managerReply', 'director.managerError', 'director.managerInterrupted']) {
      const notice = getLabel(key, lang, values);
      for (const value of Object.values(values)) expect(notice).toContain(value);
      expect(notice).not.toMatch(/\{(?:managerId|operationId|message)\}/u);
    }
  });

  it.each(['ja', 'en'] as const)('includes the operation ID in a localized director interruption notice for %s', (lang) => {
    const operationId = '11111111-1111-4111-8111-111111111111';
    const notice = getLabel('manager.conversation.director_interrupted', lang, { operationId });
    expect(notice).toContain(operationId);
    expect(notice).not.toContain('{operationId}');
    expect(notice.length).toBeGreaterThan(operationId.length);
  });

  it.each(['en', 'ja'] as const)('resolves distinct waiting, extended-thinking and responding labels for %s', (lang) => {
    const labels = ['thinking', 'extendedThinking', 'responding'].map((activity) => getLabel(`tui.ui.${activity}`, lang));
    for (const label of labels) {
      expect(label.trim().length).toBeGreaterThan(0);
      expect(label).not.toMatch(/tui\.ui\.|undefined/);
    }
    expect(new Set(labels).size).toBe(3);
  });

  it('returns a label by key (defaults to en)', () => {
    const result = getLabel('interactive.ui.intro');
    expect(result).toBe(getLabel('interactive.ui.intro', 'en'));
  });

  it.each(['en', 'ja'] as const)('returns the localized /verify command label for %s', (lang) => {
    const result = getLabel('interactive.commands.verify', lang);
    expect(result).toBeTypeOf('string');
    expect(result.length).toBeGreaterThan(0);
  });

  it.each(['en', 'ja'] as const)('returns the localized mode-disabled /verify message for %s', (lang) => {
    const result = getLabel('interactive.ui.verifyUnavailable', lang);
    expect(result).toBeTypeOf('string');
    expect(result.length).toBeGreaterThan(0);
  });

  it('throws for a non-existent key', () => {
    const missingKey = 'nonexistent.key';
    expect(() => getLabel(missingKey)).toThrow(missingKey);
  });

  it('throws for a non-existent key with language', () => {
    const missingKey = 'nonexistent.key';
    const language = 'en';
    expect(() => getLabel(missingKey, language)).toThrow(missingKey);
    expect(() => getLabel(missingKey, language)).toThrow(language);
  });

  describe('template variable substitution', () => {
    it('replaces {variableName} placeholders with provided values', () => {
      const result = getLabel('workflow.iterationLimit.maxReached', undefined, {
        currentIteration: '5',
        maxSteps: '10',
      });
      expect(result).toContain('5');
      expect(result).toContain('10');
    });

    it('replaces single variable', () => {
      const result = getLabel('workflow.notifyComplete', undefined, {
        iteration: '3',
      });
      expect(result).toContain('3');
    });
  });
});

describe('getLabelObject', () => {
  it('returns interactive UI text object', () => {
    const result = getLabelObject<{ intro: string }>('interactive.ui', 'en');
    expect(result).toHaveProperty('intro');
  });

  it('returns Japanese interactive UI text object', () => {
    const result = getLabelObject<{ intro: string }>('interactive.ui', 'ja');
    expect(result).toHaveProperty('intro');
  });

  it('throws for a non-existent key', () => {
    const missingKey = 'nonexistent.key';
    expect(() => getLabelObject(missingKey)).toThrow(missingKey);
  });
});

it.each([
  ["worktreeKept", "作業用クローンは消さずに残しました: {path}", "Kept the work clone without deleting it: {path}"],
  ["worktreeKeptUnverified", "作業用クローンは消さずに残しました。置き場の中だと確かめられなかったので、場所は出していません。", "Kept the work clone without deleting it. Its location could not be verified inside the worktree directory, so it is not shown."],
  ["keptCloneCheckStatus", "消す前に、コミットしていない変更と未追跡のファイルを確かめる: git -C <clone> status --short", "Before deleting it, check uncommitted changes and untracked files: git -C <clone> status --short"],
  ["keptCloneCheckStash", "消す前に、stash に退避した変更を確かめる: git -C <clone> stash list", "Before deleting it, check stashed changes: git -C <clone> stash list"],
  ["keptCloneCheckIgnored", "消す前に、ignore されたファイル（動画などの成果物）を確かめる: git -C <clone> status --short --ignored", "Before deleting it, check ignored files such as rendered videos: git -C <clone> status --short --ignored"],
  ["keptCloneCheckBranches", "消す前に、HEAD に入っていないコミットを持つブランチを確かめる: git -C <clone> branch --no-merged HEAD", "Before deleting it, check branches with commits that HEAD does not contain: git -C <clone> branch --no-merged HEAD"],
  ["branchCleanupFailed", "ブランチの片付けに失敗しました: {branch}", "Branch cleanup failed: {branch}"],
  ["mergeFailed", "merge に失敗しました: {branch}。プロジェクトのディレクトリで git status を見て、競合を手で解いてください。", "Merge failed: {branch}. Run git status in the project directory and resolve any conflicts by hand."],
  ["worktreeKeptOwnershipUnverified", "作業用クローンは消さずに残しました。このタスクの物だと確かめられなかったので、場所は出していません。", "Kept the work clone without deleting it. It could not be confirmed as this task's clone, so its location is not shown."],
])('provides the exact cleanup label %s in Japanese and English', (key, ja, en) => {
  expect(getLabel(`taskDeletion.${key}`, 'ja')).toBe(ja);
  expect(getLabel(`taskDeletion.${key}`, 'en')).toBe(en);
});

it.each(['ja', 'en'] as const)('omits the raw cleanup error template in %s', language => {
  expect(() => getLabel('taskDeletion.failedWithError', language)).toThrow('taskDeletion.failedWithError');
});

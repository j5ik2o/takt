import { describe, expect, it } from 'vitest';

import { TaskFileSchema, TaskRecordSchema } from '../infra/task/schema.js';
import { TaskRecordSchema as RecordSchema } from '../infra/task/taskRecordSchemas.js';
import { toTaskData } from '../infra/task/mapper.js';
import type { TaskRecord } from '../infra/task/schema.js';

const OPERATION = 'a'.repeat(32);
const OTHER_OPERATION = 'b'.repeat(32);

function mergeRecord(overrides: Record<string, unknown> = {}): TaskRecord {
  const parsed = RecordSchema.parse({
    name: 'merge-pr-123-abc',
    status: 'running',
    content: 'Merge PR #123',
    created_at: '2026-01-01T00:00:00.000Z',
    started_at: '2026-01-01T00:00:01.000Z',
    completed_at: null,
    owner_pid: 1,
    worktree: true,
    worktree_path: '/project/.worktrees/merge-pr-123',
    source: 'pr_review',
    pr_number: 123,
    branch: 'feature/pr',
    base_branch: 'main',
    workflow: 'merge-review-fix-simple',
    merge_task: true,
    merge_method: 'squash',
    merge_threat_check_max_diff_bytes: 1024,
    merge_head_repository_url: 'https://example.invalid/fork.git',
    merge_head_repository_push_urls: ['https://example.invalid/fork.git'],
    merge_initial_head_sha: '1'.repeat(40),
    merge_clone_prepared: false,
    ...overrides,
  });
  return parsed;
}

describe('PR merge clone swap operation ID schema', () => {
  it('reads an older record without the operation ID unchanged', () => {
    const record = mergeRecord();
    expect(record.merge_clone_prepared).toBe(false);
    expect(record.merge_clone_prepared_operation_id).toBeUndefined();
    expect(toTaskData('/project', record).merge_clone_prepared_operation_id).toBeUndefined();
  });

  it('keeps the operation ID with the prepared flag through the task record and the task data', () => {
    const record = mergeRecord({ merge_clone_prepared: true, merge_clone_prepared_operation_id: OPERATION });
    expect(record.merge_clone_prepared_operation_id).toBe(OPERATION);
    const data = toTaskData('/project', record);
    expect(data.merge_clone_prepared).toBe(true);
    expect(data.merge_clone_prepared_operation_id).toBe(OPERATION);
    expect(TaskFileSchema.parse({ task: 'Merge PR #123', ...data })).toMatchObject({
      merge_clone_prepared: true, merge_clone_prepared_operation_id: OPERATION,
    });
  });

  it('keeps an operation ID readable while the prepared flag is false, so the entry reports it before any change', () => {
    // The entry checks this pair before any change; the schema must not drop the saved evidence.
    const record = mergeRecord({ merge_clone_prepared: false, merge_clone_prepared_operation_id: OPERATION });
    expect(record.merge_clone_prepared_operation_id).toBe(OPERATION);
    expect(record.merge_clone_prepared).toBe(false);
  });

  it.each([
    ['an upper-case ID', 'A'.repeat(32)],
    ['a short ID', 'a'.repeat(31)],
    ['a non-hex ID', 'g'.repeat(32)],
  ])('refuses %s', (_label, operationId) => {
    expect(() => mergeRecord({ merge_clone_prepared: true, merge_clone_prepared_operation_id: operationId }))
      .toThrow();
  });

  it('accepts two different operation IDs on two records, so a retry can tell them apart', () => {
    expect(mergeRecord({ merge_clone_prepared: true, merge_clone_prepared_operation_id: OPERATION })
      .merge_clone_prepared_operation_id).toBe(OPERATION);
    expect(mergeRecord({ merge_clone_prepared: true, merge_clone_prepared_operation_id: OTHER_OPERATION })
      .merge_clone_prepared_operation_id).toBe(OTHER_OPERATION);
  });

  it('keeps a saved merge task without the swap fields readable and unchanged', () => {
    const record = TaskRecordSchema.parse(mergeRecord());
    expect(record.merge_clone_prepared).toBe(false);
    expect('merge_clone_prepared_operation_id' in record).toBe(false);
  });
});

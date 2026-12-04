# Recover one interrupted goal task

The model for [issue #362](https://github.com/j5ik2o/takt/issues/362) describes individual MCP recovery alongside bulk recovery, requeue, and a later claim. The fixed variant compares the observed attempt and owner before saving, preserves other task records, and keeps the recovery result after a visible write.

Run `quint test recovery_test.qnt --main=<module> --match=t_ --backend=typescript` from this directory for each module in `recovery_test.qnt` to check all 30 scenarios. The scenarios check both the fixed model and variants that deliberately omit a safeguard.

The model tracks one pending completion mark. The implementation tracks pending publications by attempt and returns `not_attempted` if delivery fails before it tries to clear a mark. Tests in `src/__tests__/it-goal-task-recovery.test.ts` exercise the MCP tool, persisted records, and completion delivery together.

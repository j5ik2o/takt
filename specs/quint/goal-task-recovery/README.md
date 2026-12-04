# Recover one interrupted goal task

The model for [issue #362](https://github.com/j5ik2o/takt/issues/362) describes individual MCP recovery alongside bulk recovery, requeue, and a later claim. The fixed variant compares the observed attempt and owner before saving, preserves other task records, and keeps the recovery result after a visible write.

Run `quint test recovery_test.qnt --main=<module> --match=t_ --backend=typescript` from this directory for each module in `recovery_test.qnt` to check all 30 scenarios. The scenarios check both the fixed model and variants that deliberately omit a safeguard.

## Model and integration tests

The r3 model records the recovery result at commit and handles completion delivery in a later transition. The replay scenario checks idempotence after the commit. The implementation test also replays the request after receiving the response. The stale-lock witness uses the history of recovery outcomes. The builtin integration test compares the owner file before and after the individual recovery call.

The model tracks one pending completion mark. `MarkKeptForResend` records that failed delivery skipped the clear operation. The implementation returns `not_attempted` and tracks pending publications by attempt. Integration tests show that a concurrent delivery can remove the mark before a failed delivery returns, and that clearing an older attempt preserves a newer attempt's mark.

The r3 file includes the scenario runs in each comparison module. The `t_*` runs assert the properties selected for that variant, and the `sc_*` runs remain available for inspecting the scenario traces.

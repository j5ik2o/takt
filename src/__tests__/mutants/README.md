# Mutants of the rewritten stream

One `<name>.patch` per mutant of `tools/redaction-mutants/mutants.mjs` (docs/design/redaction-rewrite.md 9,
"落ちるべき変異"). A test author writes them after the production code exists. `tools/redaction-mutants/run.mjs`
applies each to a temporary copy; the production tree is never changed.

Write a patch with paths from the repository root (`git diff` output). Change the stream, not the scanner:
the reference of P8 reads with the same scanner, so a mutated scanner hides itself from P8.

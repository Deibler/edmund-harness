---
"edmund-harness": patch
---

Move to zod 4 and clear the dependency audit.

- **zod 4.6.7.** The fix for GHSA-mrhx-c7xc-m3w5 (memory exhaustion validating an oversized array) exists only in zod 4, so the audit exception and the Dependabot hold on the major are gone. The converter that publishes each tool's JSON Schema and the server's argument checks read zod 4's definitions now. Every published tool schema and the parsed config are the same as under zod 3; a refused call words its reason differently ("Invalid input: expected string, received undefined" where it said "Required").
- **Audit.** In-range updates clear every advisory in the root and in the user portal and ideation template (`shadcn` moves to 4.24, which takes zod 4). The operator dashboard keeps four advisories in `react-router` 6, fixed only in 7, which is still held for a smoke test.
- **A test that timed out in CI.** Four mirror outbox tests wrote 2,000 rows, one commit each, to fill the outbox, which took 3 to 5 seconds on the runner. The store takes its cap as a parameter and the tests fill a small one.

---
"@hansjm10/volt-coding-agent": patch
---

feature(review): In trusted projects, [standard reviews](https://volt-cli.dev/docs/usage/#code-review) can use Streamlined verification to report regressions reproduced in self-contained JavaScript or erasable TypeScript functions without another discovery pass.

Run `/review pr <number> --streamlined` to opt in for one review. Paired clients can also request this sandboxed check.

---
"@hansjm10/volt-coding-agent": patch
---

improvement(standalone): The standalone binary starts faster, uses less memory, and is 1.5 MB smaller on Apple silicon. ([#1223](https://github.com/volt-hq/Volt/issues/1223))

On macOS arm64, the code cache brought up the prompt about 20% sooner and saved about 20 MiB per process. Removing duplicate libraries saved another 6 MiB per process. The standalone daemon also starts about 300 ms faster.

---
"@hansjm10/volt-coding-agent": patch
---

improvement(review): Volt now looks for shared causes across findings and asks a fresh subagent to test requested fixes automatically when tools permit.

The fixing agent is prompted to make at most one correction pass and report any remaining failures or verification gaps. The independent check adds time and model usage to fixes, not to the review itself.

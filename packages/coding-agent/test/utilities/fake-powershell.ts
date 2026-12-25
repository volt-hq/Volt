import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Where Windows PowerShell is under a `SystemRoot`. */
export function powerShellPath(systemRoot: string): string {
	return join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** Put a shell script in the place of Windows PowerShell under `systemRoot`; not on Windows, which cannot run one. */
export function installFakePowerShell(systemRoot: string, body: string): void {
	const program = powerShellPath(systemRoot);
	mkdirSync(dirname(program), { recursive: true });
	writeFileSync(program, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

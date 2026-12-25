import { runWindowsPowerShell } from "./windows-powershell.ts";

/**
 * Replaces the access list of the pipe `VOLT_DAEMON_PIPE_NAME` names. It opens the pipe as a client that says nothing
 * and asks only for the rights it needs. The list belongs to the pipe, so every instance the daemon creates later has
 * it too. Only .NET types, no cmdlets: no PowerShell module has to load.
 */
const RESTRICT_PIPE_ACCESS_SCRIPT = `$ErrorActionPreference = 'Stop'
try {
	$pipe = [System.IO.Pipes.NamedPipeClientStream]::new(
		'.',
		$env:VOLT_DAEMON_PIPE_NAME,
		[System.IO.Pipes.PipeAccessRights]'ReadData, ReadPermissions, ChangePermissions',
		[System.IO.Pipes.PipeOptions]::None,
		[System.Security.Principal.TokenImpersonationLevel]::None,
		[System.IO.HandleInheritability]::None
	)
	$pipe.Connect(5000)
	$access = [System.IO.Pipes.PipeSecurity]::new()
	$access.SetAccessRuleProtection($true, $false)
	$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
	$system = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
	foreach ($sid in @($user, $system)) {
		$access.AddAccessRule([System.IO.Pipes.PipeAccessRule]::new(
			$sid,
			[System.IO.Pipes.PipeAccessRights]::FullControl,
			[System.Security.AccessControl.AccessControlType]::Allow
		))
	}
	$pipe.SetAccessControl($access)
	$pipe.Dispose()
} catch {
	[Console]::Error.WriteLine($_.Exception.GetBaseException().Message)
	exit 1
}`;

/**
 * Let only the current user and SYSTEM open a listening Windows named pipe: the counterpart of a socket's mode 0600.
 * By default a pipe's access list comes from the process that created it, so the pipe of a daemon started from an
 * Administrator terminal refuses the same user's normal terminals (#1238). Node can only widen that list.
 */
export async function restrictWindowsPipeAccess(pipePath: string, timeoutMs = 15_000): Promise<void> {
	await runWindowsPowerShell(RESTRICT_PIPE_ACCESS_SCRIPT, {
		// The name without its prefix, which has one length in both its forms (`\\.\pipe\` and `\\?\pipe\`).
		env: { VOLT_DAEMON_PIPE_NAME: pipePath.slice("\\\\.\\pipe\\".length) },
		timeoutMs,
	});
}

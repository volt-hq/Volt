import { execFile } from "node:child_process";
import { join } from "node:path";
import { getExamplesPath } from "../../config.ts";

/** Play on the TUI host, falling back to the terminal bell if local playback fails. */
export function playFinishedSound(bell: () => void): void {
	const wav = join(getExamplesPath(), "sounds", "finished.wav");
	const players: [string, string[]][] = [];
	switch (process.platform) {
		case "win32": {
			const powershell = join(
				process.env.SystemRoot ?? "C:\\Windows",
				"System32",
				"WindowsPowerShell",
				"v1.0",
				"powershell.exe",
			);
			players.push([
				powershell,
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					"(New-Object System.Media.SoundPlayer $env:VOLT_FINISHED_WAV).PlaySync()",
				],
			]);
			break;
		}
		case "darwin":
			players.push(["/usr/bin/afplay", [wav]]);
			break;
		case "linux":
			for (const player of ["pw-play", "paplay", "aplay"]) players.push([player, [wav]]);
			break;
	}

	function play(): void {
		const player = players.shift();
		if (!player) {
			bell();
			return;
		}
		const [command, args] = player;
		const child = execFile(
			command,
			args,
			{
				windowsHide: true,
				timeout: 5000,
				env: { ...process.env, VOLT_FINISHED_WAV: wav },
			},
			(error) => {
				if (error) play();
			},
		);
		child.stdin?.end();
	}
	play();
}

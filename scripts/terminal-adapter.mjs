import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../packages/coding-agent/native/terminal-adapter/", import.meta.url));

export function buildTerminalAdapter(destination, notices) {
	const scratch = mkdtempSync(join(tmpdir(), "volt-terminal-"));
	const binary = join(scratch, process.platform === "win32" ? "volt.exe" : "volt");
	try {
		const args = ["--edition=2024", "-Dwarnings", "-C", "opt-level=s", "-C", "strip=symbols"];
		if (process.platform !== "win32") {
			const musl = process.platform === "linux" && process.env.VOLT_TERMINAL_MUSL === "1";
			const object = join(scratch, "tty.o");
			execFileSync(musl ? "musl-gcc" : "cc", ["-c", "-Os", "-o", object, join(source, "tty.c")]);
			if (musl) {
				// One static Linux launcher per CPU also works with an Alpine npm installation.
				const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
				args.push("--target", arch + "-unknown-linux-musl", "-C", "linker=musl-gcc");
			}
			// Link the terminal calls before libc so the static musl linker resolves them.
			execFileSync("ar", ["rcs", join(scratch, "libvolt_terminal.a"), object]);
			args.push("-L", "native=" + scratch, "-l", "static=volt_terminal");
		}
		execFileSync("rustc", [...args, join(source, "main.rs"), "-o", binary], { stdio: "inherit" });
		if (process.platform === "darwin") execFileSync("codesign", ["--sign", "-", "--force", "--timestamp=none", binary]);
		const sysroot = execFileSync("rustc", ["--print", "sysroot"], { encoding: "utf8" }).trim();
		mkdirSync(notices, { recursive: true });
		copyFileSync(join(sysroot, "share/doc/rust/COPYRIGHT-library.html"), join(notices, "rust-library.html"));
		if (process.platform === "linux") {
			const copyright = fileURLToPath(new URL("../compliance/quickjs-wasi-3.6.3/musl-COPYRIGHT", import.meta.url));
			copyFileSync(copyright, join(notices, "musl-COPYRIGHT"));
		}
		mkdirSync(dirname(destination), { recursive: true });
		copyFileSync(binary, destination);
		chmodSync(destination, 0o755);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

export function buildLocalNpmAdapter(output) {
	// Publication replaces this local development build with the six verified candidate launchers.
	const name = process.platform === "win32" ? "volt-ui.exe" : "volt-ui";
	const binary = join(output, "terminal", process.platform + "-" + process.arch, name);
	try {
		buildTerminalAdapter(binary, join(output, "terminal", "LICENSES"));
	} catch (error) {
		if (error.code !== "ENOENT" || process.env.VOLT_REQUIRE_CLEAN_SOURCE === "1") throw error;
		console.warn("Skipping the local terminal adapter. Install Rust and a C toolchain to build it.");
		return;
	}
	writeFileSync(binary + ".sha256", createHash("sha256").update(readFileSync(binary)).digest("hex") + "\n");
}

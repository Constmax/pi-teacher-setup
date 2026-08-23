/**
 * Guard Extension
 *
 * Asks for confirmation before running potentially dangerous bash commands.
 * Basic protection against model mistakes — not a security boundary.
 *
 * Rules are matched per command segment (split on &&, ||, ;, |) so chained
 * commands like `git status && rm -rf /` are caught too.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// True if the segment is an rm invocation with both recursive and force
// flags, in any form: -rf, -fr, -r -f, --recursive --force.
function rmRecursiveForce(segment: string): boolean {
	const start = segment.search(/\brm\b/);
	if (start === -1) return false;
	const flags = (segment.slice(start).match(/(?:^|\s)-{1,2}[a-zA-Z][\w-]*/g) ?? []).map((f) => f.trim());
	const recursive = flags.some((f) => /^-\w*r/i.test(f) || f === "--recursive");
	const forced = flags.some((f) => /^-\w*f/i.test(f) || f === "--force");
	return recursive && forced;
}

// [pattern, label]
const RULES: Array<[RegExp, string]> = [
	[/\bsudo\b/, "sudo"],
	[/\b(chmod|chown)\b[^;&|]*777/, "chmod/chown 777"],
	[/\bmkfs(\.\w+)?\b|\bdd\b[^;&|]*of=\/dev\//, "raw disk write"],
];

function matchRule(command: string): string | undefined {
	for (const segment of command.split(/&&|\|\||[;|]/)) {
		if (rmRecursiveForce(segment)) return "forced recursive delete (rm -rf style)";
		for (const [pattern, label] of RULES) {
			if (pattern.test(segment)) return label;
		}
	}
	return undefined;
}

export default function (pi: ExtensionAPI) {
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "bash") return undefined;

		const label = matchRule(event.input.command as string);
		if (!label) return undefined;

		if (!ctx.hasUI) {
			return { block: true, reason: `Blocked: ${label} (no UI available to confirm)` };
		}

		const allowed = await ctx.ui.confirm(
			"Potentially dangerous command",
			`${label}:\n\n  ${event.input.command}\n\nRun anyway?`,
		);

		if (!allowed) {
			return { block: true, reason: `Blocked by user: ${label}` };
		}
		return undefined;
	});
}

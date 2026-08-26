import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

const VAULT = path.resolve(import.meta.dirname, "../..");
const PI_PACKAGE =
	process.env.PI_PKG ?? "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent";
const requireFromPi = createRequire(path.join(PI_PACKAGE, "package.json"));

function packageMain(packageName) {
	const root = path.join(PI_PACKAGE, "node_modules", packageName);
	const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
	return path.join(root, manifest.main ?? "dist/index.js");
}

const jitiModule = await import(
	pathToFileURL(path.join(PI_PACKAGE, "node_modules/jiti/lib/jiti.mjs")).href
);
const jiti = jitiModule.createJiti(import.meta.url, {
	moduleCache: false,
	alias: {
		typebox: requireFromPi.resolve("typebox"),
		"@earendil-works/pi-ai": packageMain("@earendil-works/pi-ai"),
		"@earendil-works/pi-tui": packageMain("@earendil-works/pi-tui"),
		"@earendil-works/pi-coding-agent": path.join(PI_PACKAGE, "dist/index.js"),
	},
});

let checks = 0;
async function check(name, fn) {
	await fn();
	checks += 1;
	console.log(`  ✅ ${name}`);
}

const tools = {};
const handlers = {};
const fakePi = {
	registerTool(tool) {
		tools[tool.name] = tool;
	},
	on(event, handler) {
		(handlers[event] ??= []).push(handler);
	},
	appendEntry() {},
};

const extension = await jiti.import(path.join(VAULT, ".pi/extensions/md-log.ts"), {
	default: true,
});
extension(fakePi);
assert.ok(tools.mdlog, "mdlog tool was not registered");

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mdlog-format-"));
const ctx = {
	cwd: sandbox,
	hasUI: false,
	sessionManager: { getBranch: () => [] },
};
const tool = tools.mdlog;

async function execute(params) {
	return tool.execute("test-call", params, undefined, undefined, ctx);
}

const startResult = await execute({
	action: "start",
	path: "formatting.md",
	title: "Markdown Formatting",
});
assert.equal(startResult.details.path.endsWith("formatting.md"), true);
const notePath = startResult.details.path;

const markdown = [
	"",
	"    const indented = true;  ",
	"",
	"## Formatted section",
	"",
	"A **bold** value and an *italic* value.  ",
	"Next line after a hard break.",
	"",
	"- first item",
	"  - nested item",
	"",
	"| Name | Value |",
	"| --- | ---: |",
	"| answer | 42 |",
	"",
	"> A blockquote",
	"",
	"```ts",
	"const answer = 42;",
	"```",
	"",
].join("\r\n");

await check("saved note preserves Markdown syntax, indentation, and hard-break spaces", async () => {
	const result = await execute({ action: "append", content: markdown });
	assert.equal(result.details.error, undefined);

	const expected = markdown
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.slice(1, -1)
		.join("\n");
	const saved = fs.readFileSync(notePath, "utf8");
	assert.ok(saved.endsWith(`\n${expected}\n`), "saved Markdown was changed or flattened");
	assert.match(saved, /^# Markdown Formatting/m);
	assert.match(saved, /^    const indented = true;  $/m);
	assert.match(saved, /^A \*\*bold\*\* value and an \*italic\* value\.  $/m);
});

const themeModule = await import(
	pathToFileURL(path.join(PI_PACKAGE, "dist/modes/interactive/theme/theme.js")).href
);
themeModule.initTheme("dark");
const renderTheme = themeModule.theme;

function renderContext(args, overrides = {}) {
	return {
		args,
		toolCallId: "test-call",
		invalidate() {},
		lastComponent: undefined,
		state: {},
		cwd: sandbox,
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		...overrides,
	};
}

function plain(component, width = 88) {
	return component.render(width).map(stripVTControlCharacters).join("\n");
}

await check("tool call renders appended content through pi's Markdown component", async () => {
	const args = { action: "append", content: markdown };
	const rendered = plain(tool.renderCall(args, renderTheme, renderContext(args)));
	assert.match(rendered, /mdlog append/);
	assert.match(rendered, /Formatted section/);
	assert.match(rendered, /bold/);
	assert.match(rendered, /nested item/);
	assert.match(rendered, /Name.*Value/);
	assert.match(rendered, /A blockquote/);
	assert.doesNotMatch(rendered, /"content"|\\n/);
	assert.ok(rendered.split("\n").length >= 12, "Markdown rendered as one text blob");
});

await check("tool result is compact and names the saved note", async () => {
	const args = { action: "append", content: markdown };
	const result = {
		content: [{ type: "text", text: "Appended." }],
		details: { path: notePath },
	};
	const rendered = plain(
		tool.renderResult(
			result,
			{ expanded: false, isPartial: false },
			renderTheme,
			renderContext(args),
		),
	);
	assert.match(rendered, /Markdown saved/);
	assert.match(rendered, /formatting\.md/);
	assert.doesNotMatch(rendered, new RegExp(sandbox.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

await check("invalid Mermaid remains rejected without changing the note", async () => {
	const before = fs.readFileSync(notePath, "utf8");
	const result = await execute({
		action: "append",
		content: "```mermaid\nA --> B\n```",
	});
	assert.equal(result.details.error, true);
	assert.equal(fs.readFileSync(notePath, "utf8"), before);
});

await check("blank Markdown is rejected", async () => {
	const result = await execute({ action: "append", content: " \r\n\t\r\n " });
	assert.equal(result.details.error, true);
	assert.match(result.content[0].text, /non-empty Markdown/);
});

// Verbatim from the session that motivated the guard
// (~/.pi/agent/sessions/…/2026-08-26T12-25-12…jsonl): the model sent this
// already flattened, and the extension wrote it faithfully.
const FLATTENED = [
	"### Dolo-agit-Subsumtion in vier Sätzen",
	"",
	"Eine vollständige Subsumtion verbindet Befund und Rechtsfolge: (1) Der Kläger verlangt eine bestimmte Leistung. (2) Der Beklagte kann gerade diese Leistung aufgrund eines fälligen und durchsetzbaren Gegenanspruchs sofort zurückverlangen. (3) Die Zwischenleistung hätte deshalb keinen dauerhaften rechtlichen Nutzen. (4) Die Anspruchsausübung ist nach § 242 BGB unzulässig; die Klage ist im Umfang der Übereinstimmung unbegründet.",
].join("\n");

await check("a list flattened into one paragraph is rejected without changing the note", async () => {
	const before = fs.readFileSync(notePath, "utf8");
	const result = await execute({ action: "append", content: FLATTENED });
	assert.equal(result.details.error, true);
	assert.match(result.content[0].text, /4 enumerators/);
	assert.match(result.content[0].text, /1\. Der Kläger verlangt/);
	assert.equal(fs.readFileSync(notePath, "utf8"), before);
});

await check("the same points as a real list are accepted", async () => {
	const result = await execute({
		action: "append",
		content: [
			"### Dolo-agit-Subsumtion in vier Sätzen",
			"",
			"Eine vollständige Subsumtion verbindet Befund und Rechtsfolge:",
			"",
			"1. Der Kläger verlangt eine bestimmte Leistung.",
			"2. Der Beklagte kann **gerade diese** Leistung sofort zurückverlangen.",
			"3. Die Zwischenleistung hätte keinen dauerhaften rechtlichen Nutzen.",
			"4. Die Anspruchsausübung ist nach § 242 BGB unzulässig.",
		].join("\n"),
	});
	assert.equal(result.details.error, undefined);
	assert.match(fs.readFileSync(notePath, "utf8"), /^1\. Der Kläger verlangt eine bestimmte Leistung\.$/m);
});

await check("statute paragraph citations do not trip the guard", async () => {
	const result = await execute({
		action: "append",
		content:
			"§ 320 (1) BGB gewährt die Einrede, § 320 (2) BGB begrenzt sie bei Teilleistung und § 320 (3) BGB " +
			"schließt sie aus. Auch § 273 (1) BGB und § 273 (3) BGB gehören in diese Reihe.",
	});
	assert.equal(result.details.error, undefined);
});

await check("an enumerator inside a fenced block or a real list is left alone", async () => {
	const result = await execute({
		action: "append",
		content: [
			"```text",
			"(1) erster Punkt. (2) zweiter Punkt. (3) dritter Punkt.",
			"```",
			"",
			"- (1) erster Punkt. (2) zweiter Punkt. (3) dritter Punkt.",
		].join("\n"),
	});
	assert.equal(result.details.error, undefined);
});

const quizHandler = handlers.message_end?.[0];
assert.ok(quizHandler, "no message_end handler registered");

async function recordQuiz(details) {
	const before = fs.readFileSync(notePath, "utf8");
	await quizHandler({ message: { role: "toolResult", toolName: "quiz", details } }, ctx);
	return fs.readFileSync(notePath, "utf8").slice(before.length);
}

await check("a multi-line correction opens its own block instead of trailing the label", async () => {
	const record = await recordQuiz({
		passed: false,
		question: "Wie subsumierst du den dolo-agit-Einwand?",
		learnerAnswer: "Beide Ansprüche beträfen denselben Gegenstand.",
		correctAnswer: ["Drei Schritte:", "", "1. Kongruenz der Ansprüche.", "2. Sofortige Durchsetzbarkeit."].join("\n"),
		concept: "dolo-agit-subsumtion",
	});
	assert.match(record, /\*\*Correct:\*\*\n\nDrei Schritte:/);
	assert.match(record, /^1\. Kongruenz der Ansprüche\.$/m);
});

await check("a one-line correction still shares the label's line", async () => {
	const record = await recordQuiz({
		passed: false,
		question: "Welche Norm greift?",
		learnerAnswer: "§ 273 BGB.",
		correctAnswer: "§ 320 Abs. 1 BGB.",
	});
	assert.match(record, /\*\*Correct:\*\* § 320 Abs\. 1 BGB\./);
});

await check("a multi-line question keeps its list under the Q label", async () => {
	const record = await recordQuiz({
		passed: true,
		question: ["Eine vollständige Subsumtion verbindet vier Punkte:", "", "1. Welche Leistung verlangt der Kläger?", "2. Kann der Beklagte sie zurückverlangen?"].join("\n"),
		learnerAnswer: "A verlangt Übereignung, B kann sofort Rückübereignung verlangen.",
	});
	assert.match(record, /\*\*Q:\*\*\n\nEine vollständige Subsumtion verbindet vier Punkte:/);
	assert.match(record, /^1\. Welche Leistung verlangt der Kläger\?$/m);
});

fs.rmSync(sandbox, { recursive: true, force: true });
console.log(`\n${checks} checks passed.`);

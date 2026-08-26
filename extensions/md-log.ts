import * as fs from "node:fs";
import * as path from "node:path";
import {
	getMarkdownTheme,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Container, Markdown, Spacer, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

/**
 * Safe, session-persistent Markdown transcript logger.
 *
 * start(path) creates a note or appends a new session section without deleting
 * existing content. The active path is persisted in the pi session so a reload
 * can restore it.
 *
 * What lands in the note is the structured artifact, not the conversation:
 * quiz records (rendered from the tool's `details`) and whatever the tutor
 * appends deliberately. Assistant prose is NOT captured — measured on a real
 * session it was 11.7 KB against 6.6 KB of structured records, and every
 * passage of it already existed in the chat.
 */

const STATE_TYPE = "ai-tutor-mdlog-state";

// Every session log lives here, vault-relative. Change this one line to move
// them. Notes were previously scattered — the model invented "Sessions/" one
// session and "Lernen/Sessions/" the next — so the folder is not the model's
// choice to make: only the file name is.
// Vault-Anpassung (A66): nicht Lernen/ neben dem Projekt (A35), sondern das
// beschlossene Sitzungsverzeichnis im Vault (2026-08-24 auf Wunsch geändert).
const LOG_ROOT = "Mein Ordner/Sessions";

interface LogState {
	path: string | null;
	title?: string | null;
}

interface QuizDetails {
	passed?: boolean;
	shaky?: boolean;
	question?: string;
	learnerAnswer?: string;
	correctAnswer?: string;
	explanation?: string;
	feedback?: string;
	concept?: string;
}

interface MdLogDetails {
	path: string | null;
	alreadyActive?: boolean;
	error?: boolean;
}

let target: string | null = null;
let title: string | null = null;

const MdLogParams = Type.Object({
	action: StringEnum(["start", "stop", "status", "append"] as const),
	path: Type.Optional(
		Type.String({
			description:
				"File name for the session note, e.g. \"vectors-ch1.md\" (start mode). The folder is fixed — any directory part is ignored.",
		}),
	),
	content: Type.Optional(
		Type.String({
			description:
				"Markdown source to append (append mode). Headings, paragraphs, emphasis, lists, tables, blockquotes, links, LaTeX, and fenced code are preserved.",
		}),
	),
	title: Type.Optional(
		Type.String({
			description:
				"Topic heading for the note, e.g. \"Span and basis vectors\" (start mode). Defaults to a generic heading.",
		}),
	),
});

// Mermaid renders nothing without a diagram-type declaration, and Obsidian
// gives no useful error when it is missing — the block just silently fails.
const MERMAID_TYPES =
	/^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram(-v2)?|erDiagram|journey|gantt|pie|mindmap|timeline|quadrantChart|requirementDiagram|gitGraph|C4Context|sankey-beta|xychart-beta|block-beta)\b/;

const MERMAID_TEMPLATE = [
	"```mermaid",
	"flowchart TD",
	'  A["label"] --> B["label"]',
	"```",
].join("\n");

/**
 * Check every ```mermaid fence in `text`. Leading indentation on the
 * declaration line is normalised silently (harmless); a missing declaration is
 * an error the caller has to fix, because guessing the diagram type would just
 * hide the mistake from the model that keeps making it.
 */
function checkMermaid(text: string): { content: string; error?: string } {
	const fence = /^([ \t]*)```[ \t]*mermaid[ \t]*\n([\s\S]*?)^\1?```[ \t]*$/gm;
	let error: string | undefined;

	const content = text.replace(fence, (whole, indent: string, body: string) => {
		const lines = body.split("\n");
		const first = lines.findIndex((line) => line.trim() !== "");
		if (first === -1) {
			error ??= "A ```mermaid block is empty.";
			return whole;
		}

		const declaration = lines[first].trim();
		if (!MERMAID_TYPES.test(declaration)) {
			error ??=
				`A \`\`\`mermaid block starts with "${declaration.slice(0, 40)}" — that is not a diagram type, ` +
				`so Obsidian renders nothing. The first line inside the fence must declare the type. Use:\n\n${MERMAID_TEMPLATE}\n\n` +
				"Quote every node label, and keep labels ASCII.";
			return whole;
		}

		// Strip indentation from the declaration line only; the body keeps its shape.
		lines[first] = declaration;
		return `${indent}\`\`\`mermaid\n${lines.join("\n")}${indent}\`\`\``;
	});

	return { content, error };
}

// Sentence-initial only. "§ 320 (1) BGB" and "§ 273 Abs. 3" must never trip
// this: the enumerator has to open a sentence, not sit inside a citation.
const INLINE_ENUMERATOR =
	/(?:^|[.!?;:]["'»)\]]?\s)(\(\d{1,2}\)|\d{1,2}\)|erstens|zweitens|drittens|viertens|fünftens)(?=[\s,])/giu;

// A block that carries any of these is already structured — leave it alone.
const STRUCTURED_LINE = /^[ \t]*(#{1,6}\s|[-*+]\s|\d{1,2}[.)]\s|>|\||\[\^|:{3})/;

const ENUMERATION_EXAMPLE = [
	"Eine vollständige Subsumtion verbindet Befund und Rechtsfolge:",
	"",
	"1. Der Kläger verlangt eine bestimmte Leistung.",
	"2. Der Beklagte kann gerade diese Leistung sofort zurückverlangen.",
	"3. Die Zwischenleistung hätte keinen dauerhaften rechtlichen Nutzen.",
].join("\n");

/**
 * Inline enumerators — "(1) … (2) … (3) …", "1) … 2) …", "erstens … zweitens …"
 * — running through one paragraph are a list the model flattened on its way
 * into the note. Measured on a real session: eleven appends, not one of them
 * carrying a list or a table, while the chat copy of the same material used
 * clean numbered lists throughout.
 *
 * Reject rather than accept-with-a-warning. A warning arrives after the write,
 * and by then the blob is in the note; the Mermaid guard next door shows that
 * the model fixes and resends when the tool simply says no.
 *
 * Scope is deliberately narrow — three distinct enumerators, sentence-initial,
 * inside a paragraph that carries no list, table, quote, heading or code. A
 * paragraph is the only place where this pattern is unambiguously a lost list.
 */
function checkEnumeration(text: string): string | undefined {
	for (const block of paragraphBlocks(text)) {
		const tokens = new Set<string>();
		for (const [, token] of block.matchAll(INLINE_ENUMERATOR)) {
			tokens.add(token.toLowerCase());
		}
		if (tokens.size < 3) continue;

		const preview = block.replace(/\s+/g, " ").slice(0, 120);
		return (
			`A paragraph strings ${tokens.size} enumerators through running text — ` +
			`"${preview}…". That is a list flattened into prose, and it reads as one grey block in Obsidian. ` +
			`Send the same points as real Markdown:\n\n${ENUMERATION_EXAMPLE}\n\n` +
			"Keep the sentence that motivates them as a paragraph; only the enumerated points become the list."
		);
	}
	return undefined;
}

/**
 * Split into blank-line-separated blocks, dropping fenced code, indented code,
 * and every block that already carries structure. What remains is prose.
 */
function paragraphBlocks(text: string): string[] {
	const blocks: string[] = [];
	let current: string[] = [];
	let fence: string | null = null;

	const flush = (): void => {
		if (current.length === 0) return;
		const block = current;
		current = [];
		if (block.some((line) => STRUCTURED_LINE.test(line) || /^[ \t]{4,}\S/.test(line))) return;
		blocks.push(block.join("\n"));
	};

	for (const line of text.split("\n")) {
		const fenceMatch = /^[ \t]*(```+|~~~+)/.exec(line);
		if (fenceMatch) {
			if (fence === null) {
				flush();
				fence = fenceMatch[1][0];
			} else if (fenceMatch[1][0] === fence) {
				fence = null;
			}
			continue;
		}
		if (fence !== null) continue;
		if (line.trim() === "") flush();
		else current.push(line);
	}
	flush();
	return blocks;
}

/**
 * Normalize transport-level line endings and remove only surrounding blank
 * lines. Do not use String.trim(): leading indentation and trailing spaces on
 * content lines are meaningful Markdown (indented code and hard line breaks).
 */
function normalizeMarkdown(text: string): string {
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	while (lines.length > 0 && lines[0].trim() === "") lines.shift();
	while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
	return lines.join("\n");
}

/**
 * Only the file name is honoured; any directory part is discarded and the note
 * lands in LOG_ROOT. Taking the basename also makes escaping the folder
 * impossible by construction — "../../elsewhere.md" resolves to "elsewhere.md"
 * inside LOG_ROOT — so no traversal check is needed.
 */
function resolveNotePath(rawPath: string, cwd: string): string {
	const name = path.basename(rawPath.trim());
	if (!name || name === "." || name === "..") {
		throw new Error("The log path must include a file name.");
	}
	if (path.extname(name).toLowerCase() !== ".md") {
		throw new Error("The log path must have a .md extension.");
	}
	return path.join(cwd, LOG_ROOT, name);
}

function sessionMetadata(): string {
	// Local time: the note is read by a human in this timezone, not in UTC.
	return `_Linked ${new Date().toLocaleString("sv-SE")}_\n\n`;
}

function noteHeading(): string {
	return `# ${title?.trim() || "Learning Session"}\n\n${sessionMetadata()}`;
}

function beginOrAppendSession(filePath: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });

	if (!fs.existsSync(filePath) || fs.statSync(filePath).size === 0) {
		fs.writeFileSync(filePath, noteHeading(), "utf8");
		return;
	}

	// Never overwrite an existing note. Add a clearly separated session instead.
	fs.appendFileSync(
		filePath,
		`\n---\n\n## ${title?.trim() || "New learning session"}\n\n${sessionMetadata()}`,
		"utf8",
	);
}

/**
 * Append, but never to a file that vanished underneath us. If the note was
 * deleted or renamed in Obsidian mid-session, silently appending would rebuild
 * a headerless orphan; recreate the header instead.
 */
function appendToNote(filePath: string, text: string): void {
	if (!fs.existsSync(filePath)) {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		fs.writeFileSync(filePath, noteHeading(), "utf8");
	}
	fs.appendFileSync(filePath, text, "utf8");
}

function restoreTarget(ctx: ExtensionContext): void {
	target = null;
	title = null;

	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== STATE_TYPE) continue;
		const state = entry.data as LogState | undefined;
		if (state && (state.path === null || typeof state.path === "string")) {
			target = state.path;
			title = state.title ?? null;
		}
	}
}

/**
 * Label and value share a line only while the value is one line. A multi-line
 * value — a numbered correction, a quoted schema — has to open its own block:
 * glued behind the label its first line becomes a paragraph and every line
 * after it is swallowed as lazy continuation, so the list stops rendering.
 */
function labelled(label: string, value: string): string {
	const text = value.trim();
	return text.includes("\n") ? `**${label}**\n\n${text}` : `**${label}** ${text}`;
}

/**
 * The note record: question, his answer, verdict, correction — once each, in
 * that order. Built from `details` rather than the visible result, because the
 * visible result is deliberately terse and the note is not.
 */
function renderQuizRecord(details: QuizDetails | undefined): string | null {
	if (!details?.question?.trim() || !details.learnerAnswer?.trim()) return null;

	const verdict = details.passed ? (details.shaky ? "PASS — shaky" : "PASS") : "REVIEW";
	const parts = [`\n${labelled("Q:", details.question)}`];
	parts.push(`> ${details.learnerAnswer.trim().replace(/\n/g, "\n> ")}`);

	let line = `**${verdict}**`;
	if (details.concept?.trim()) line += ` — _${details.concept.trim()}_`;
	parts.push(line);

	if (!details.passed) {
		if (details.correctAnswer?.trim()) parts.push(labelled("Correct:", details.correctAnswer));
		if (details.explanation?.trim()) parts.push(details.explanation.trim());
	}

	// Note-only: the visible tool result never carries this.
	if (details.feedback?.trim()) parts.push(details.feedback.trim());

	return `${parts.join("\n\n")}\n`;
}

export default function (pi: ExtensionAPI) {
	const persistTarget = (next: string | null, nextTitle: string | null = null): void => {
		target = next;
		title = nextTitle;
		try {
			pi.appendEntry<LogState>(STATE_TYPE, { path: next, title: nextTitle });
		} catch {
			// Persisting state is best-effort; never take the session down for it.
		}
	};

	pi.on("session_start", async (_event, ctx) => restoreTarget(ctx));
	pi.on("session_tree", async (_event, ctx) => restoreTarget(ctx));

	pi.registerTool({
		name: "mdlog",
		label: "Session Log",
		description:
			"Manage the Markdown transcript for a learning session. start(path, title) creates or appends safely — pass a file name only; every note is created in the `Mein Ordner/Sessions` folder and any directory you pass is ignored, and `title` becomes the note heading. status() reports the active note, stop() unlinks it, and append(content) preserves structured Markdown in the note and renders the same formatting in pi. Chat prose is not logged — append what should persist. Two things are validated and rejected rather than silently written: a Mermaid block whose first line does not declare a diagram type (`flowchart TD`), and a paragraph that flattens a list into inline `(1) … (2) … (3) …` enumerators.",
		promptGuidelines: [
			"When using mdlog append, preserve the source structure as Markdown: keep headings, blank lines, lists, tables, blockquotes, links, math, and fenced code instead of flattening them into a prose blob. Enumerable content — prerequisites, steps, the points of an argument — goes in as a real list; reasoning stays prose.",
			"mdlog append rejects a paragraph that strings three or more enumerators through running text: write `1. …` on its own line, never `(1) … (2) … (3) …` inside a sentence. If you said it in chat as a list, it goes into the note as that same list.",
		],
		parameters: MdLogParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				if (params.action === "status") {
					return {
						content: [
							{
								type: "text",
								text: target ? `Active log: ${target}` : "No active session log.",
							},
						],
						details: { path: target },
					};
				}

				if (params.action === "start") {
					if (!params.path) throw new Error("mdlog start requires a path.");
					const absolute = resolveNotePath(params.path, ctx.cwd);

					// Starting the note that is already active must not stamp a second
					// "New learning session" separator into it.
					if (target === absolute && fs.existsSync(absolute)) {
						return {
							content: [{ type: "text", text: `Already logging to ${absolute}.` }],
							details: { path: absolute, alreadyActive: true },
						};
					}

					// noteHeading() reads the module-level title, so set it first.
					title = params.title?.trim() || null;
					beginOrAppendSession(absolute);
					persistTarget(absolute, title);
					return {
						content: [
							{
								type: "text",
								text: `Linked session log to ${absolute}. Existing content was preserved.`,
							},
						],
						details: { path: absolute },
					};
				}

				if (params.action === "stop") {
					if (!target) {
						return {
							content: [{ type: "text", text: "No active session log." }],
							details: { path: null },
						};
					}
					persistTarget(null);
					return {
						content: [{ type: "text", text: "Stopped session logging." }],
						details: { path: null },
					};
				}

				if (!target) throw new Error("No active log. Call mdlog start(path) first.");
				if (params.content === undefined) throw new Error("mdlog append requires content.");

				const markdown = normalizeMarkdown(params.content);
				if (!markdown) throw new Error("mdlog append requires non-empty Markdown.");

				// Reject rather than repair: a diagram that silently fails to render is
				// exactly the bug this guard exists for, and the model needs to see it.
				const { content, error } = checkMermaid(markdown);
				if (error) throw new Error(`${error}\n\nNothing was written. Fix the block and retry.`);

				// Same contract for a list flattened into prose: the note is a written
				// document, and a paragraph of "(1) … (2) … (3) …" is the one shape that
				// says the structure was dropped on the way in.
				const flattened = checkEnumeration(content);
				if (flattened)
					throw new Error(`${flattened}\n\nNothing was written. Reformat and retry.`);

				// Leading blank line so an appended heading never collides with the
				// line above it; quiz records separate themselves the same way. The
				// Markdown itself is otherwise byte-preserved after newline normalization.
				appendToNote(target, `\n${content}\n`);
				return { content: [{ type: "text", text: "Appended." }], details: { path: target } };
			} catch (error) {
				return {
					content: [
						{
							type: "text",
							text: `mdlog error: ${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: { path: target, error: true },
					isError: true,
				};
			}
		},

		renderCall(args, theme, context) {
			const action = args.action ?? "…";
			const header =
				theme.fg("toolTitle", theme.bold("mdlog ")) + theme.fg("accent", action);

			if (action === "append") {
				const container = new Container();
				container.addChild(new Text(header, 0, 0));

				const markdown =
					typeof args.content === "string" ? normalizeMarkdown(args.content) : "";
				if (markdown) {
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(markdown, 0, 0, getMarkdownTheme()));
				} else {
					const label = context.argsComplete ? "(empty Markdown)" : "Receiving Markdown…";
					container.addChild(new Text(theme.fg("dim", label), 0, 0));
				}
				return container;
			}

			let text = header;
			if (action === "start" && args.path?.trim()) {
				text += ` ${theme.fg("accent", path.basename(args.path.trim()))}`;
				if (args.title?.trim()) text += `\n${theme.fg("muted", args.title.trim())}`;
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, { isPartial }, theme, context) {
			if (isPartial) return new Text(theme.fg("warning", "Writing Markdown…"), 0, 0);

			const details = result.details as MdLogDetails | undefined;
			const textBlock = result.content.find((block) => block.type === "text");
			const message = textBlock?.type === "text" ? textBlock.text : "";

			if (details?.error || context.isError) {
				const container = new Container();
				container.addChild(new Text(theme.fg("error", "✗ mdlog"), 0, 0));
				const explanation = message.replace(/^mdlog error:\s*/, "").trim();
				if (explanation) {
					container.addChild(new Spacer(1));
					container.addChild(new Markdown(explanation, 0, 0, getMarkdownTheme()));
				}
				return container;
			}

			const fileName = details?.path ? path.basename(details.path) : null;
			switch (context.args.action) {
				case "append":
					return new Text(
						theme.fg("success", "✓ Markdown saved") +
							(fileName ? ` ${theme.fg("dim", fileName)}` : ""),
						0,
						0,
					);
				case "start":
					return new Text(
						details?.alreadyActive
							? theme.fg("muted", `Already linked${fileName ? `: ${fileName}` : ""}`)
							: theme.fg("success", `✓ Linked${fileName ? ` ${fileName}` : " session log"}`),
						0,
						0,
					);
				case "status":
					return new Text(
						fileName
							? theme.fg("muted", `Active log: ${fileName}`)
							: theme.fg("dim", "No active session log."),
						0,
						0,
					);
				case "stop":
					return new Text(theme.fg("muted", message || "Stopped session logging."), 0, 0);
				default:
					return new Text(theme.fg("muted", message), 0, 0);
			}
		},
	});

	// Quiz records only. Assistant prose stays in the chat; user messages reach
	// the note through the quiz record, where they sit under their question.
	pi.on("message_end", async (event, ctx) => {
		if (!target) return;

		const message = event.message as {
			role?: string;
			toolName?: string;
			details?: QuizDetails;
		};
		if (message.role !== "toolResult" || message.toolName !== "quiz") return;

		const block = renderQuizRecord(message.details);
		if (!block) return;

		const note = target;
		try {
			appendToNote(note, block);
		} catch (error) {
			// A deleted/unwritable note must not break the pi session — but silently
			// dropping the rest of the transcript is worse than saying so.
			persistTarget(null);
			const reason = error instanceof Error ? error.message : String(error);
			if (ctx.hasUI) {
				ctx.ui.notify(`Session logging stopped: ${note} is not writable (${reason}).`, "warning");
			}
		}
	});
}

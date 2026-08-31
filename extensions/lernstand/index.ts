import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
	buildSource,
	computeVerdict,
	countAttempts,
	FEHLERKATEGORIEN,
	firstAttempts,
	normalizeIdentity,
	parseCatalogIds,
	parseSlotCandidates,
	recordIdentity,
	SLOT_ID_REGEX,
	type QuizRecord,
	type VerdictCounts,
} from "./core.ts";

/**
 * Lernstand booking — the vault-side end of the teach skill (Paket E).
 *
 * At session end the tutor books exactly one Berührung per touched catalog
 * theme via `lernstand.py add --methode lehrer-einheit`. The verdict is NEVER
 * the model's free judgement: it is computed here from this session's quiz
 * records (first attempts only) using the vault's A56/A59 partition. The CLI
 * stays the single writer of the ledger — this tool only assembles and runs
 * it, so a foreign agent cannot corrupt the protocol even if this file drifts
 * from vault rules.
 *
 * Quiz records are captured from toolResult messages and persisted into the
 * session tree, so a mid-session reload rebuilds the full protocol.
 */

const STATE_TYPE = "ai-tutor-lernstand-quiz";
const SESSION_STATE_TYPE = "ai-tutor-lernstand-session";

// Alle Planungsdateien, die dieses Werkzeug liest oder benennt, liegen hier
// relativ zum Vault. Bei einem Umzug des Ordners nur diese eine Zeile ändern.
// Zuvor stand hier `daily/_planung/...`; nach dem Umzug unter „Mein Ordner/“
// brach der veraltete Präfix Katalogzugriff und damit jede Buchung still.
const PLANUNG_ROOT = "Mein Ordner/daily/_planung";

const CATALOG_RELATIVE = `${PLANUNG_ROOT}/themen-katalog.md`;
const BUCHUNGSREGELN_RELATIVE = `${PLANUNG_ROOT}/buchungsregeln.md`;
const LEDGER_RELATIVE = `${PLANUNG_ROOT}/beruehrungen.tsv`;
const DAILY_NOTES_RELATIVE = "Mein Ordner/daily/Daily Notes";

interface StoredQuizRecord {
	passed: boolean;
	shaky?: boolean;
	question?: string;
	concept?: string;
}

interface SessionState {
	startedAt: string;
	slotByThema: Record<string, string>;
}

/** Sitzungsursprung; aus dem Session-Tree wiederhergestellt, damit A50 stabil bleibt. */
let sessionStart = new Date();
let sessionState: SessionState = { startedAt: sessionStart.toISOString(), slotByThema: {} };

let quizProtocol: StoredQuizRecord[] = [];

function restoreSession(ctx: ExtensionContext): void {
	quizProtocol = [];
	let restoredState: SessionState | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom") continue;
		if (entry.customType === STATE_TYPE) {
			const data = entry.data as StoredQuizRecord | undefined;
			if (data && typeof data.passed === "boolean") quizProtocol.push(data);
			continue;
		}
		if (entry.customType === SESSION_STATE_TYPE) {
			const data = entry.data as Partial<SessionState> | undefined;
			if (typeof data?.startedAt !== "string") continue;
			const slots = data.slotByThema;
			restoredState = {
				startedAt: data.startedAt,
				slotByThema: slots && typeof slots === "object" ? { ...slots } : {},
			};
		}
	}
	if (restoredState) {
		sessionState = restoredState;
		const restored = new Date(restoredState.startedAt);
		if (!Number.isNaN(restored.getTime())) sessionStart = restored;
		return;
	}

	sessionStart = new Date();
	sessionState = { startedAt: sessionStart.toISOString(), slotByThema: {} };
}

function persistSessionState(pi: ExtensionAPI): void {
	try {
		pi.appendEntry<SessionState>(SESSION_STATE_TYPE, {
			startedAt: sessionState.startedAt,
			slotByThema: { ...sessionState.slotByThema },
		});
	} catch {
		// Persistenz ist best effort; der Speicherzustand gilt für diesen Lauf weiter.
	}
}

function sessionDate(): string {
	return sessionStart.toLocaleDateString("sv-SE");
}

function loadDailyNote(cwd: string): { date: string; candidates: ReturnType<typeof parseSlotCandidates> } {
	const date = sessionDate();
	const notePath = path.join(cwd, DAILY_NOTES_RELATIVE, `${date}.md`);
	if (!fs.existsSync(notePath)) return { date, candidates: [] };
	return { date, candidates: parseSlotCandidates(fs.readFileSync(notePath, "utf8")) };
}

function scopedAttempts(records: StoredQuizRecord[], concepts?: string[]): QuizRecord[] {
	if (!concepts?.length) return records;
	const wanted = new Set(concepts.map(normalizeIdentity));
	return records.filter((record) => {
		const id = recordIdentity(record);
		return id !== null && wanted.has(id);
	});
}

function countsSummary(counts: VerdictCounts): string {
	return `${counts.n} Erstversuch(e): ${counts.clean} ✅ · ${counts.shaky} 🟡 · ${counts.fail} ❌`;
}

function loadCatalogIds(cwd: string): Set<string> {
	const catalogPath = path.join(cwd, CATALOG_RELATIVE);
	const markdown = fs.readFileSync(catalogPath, "utf8"); // throws → caller reports
	return parseCatalogIds(markdown);
}

function buildCliArgs(params: {
	themaId: string;
	ergebnis: string;
	quelle: string;
	slotId?: string;
	fehlerkategorie?: string;
}): string[] {
	const args = [
		"lernstand.py",
		"add",
		"--thema-id",
		params.themaId,
		"--methode",
		"lehrer-einheit",
		"--ergebnis",
		params.ergebnis,
		"--quelle",
		params.quelle,
	];
	if (params.slotId) args.push("--slot-id", params.slotId);
	if (params.fehlerkategorie) args.push("--fehlerkategorie", params.fehlerkategorie);
	return args;
}

function runLernstandAdd(cwd: string, args: string[]): { ok: boolean; output: string } {
	try {
		const stdout = execFileSync("python3", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		return { ok: true, output: stdout.trim() };
	} catch (error) {
		const err = error as { status?: number; stdout?: string; stderr?: string; message?: string };
		const parts = [`lernstand.py brach ab (exit ${err.status ?? "?"}).`];
		if (err.stdout?.trim()) parts.push(err.stdout.trim());
		if (err.stderr?.trim()) parts.push(err.stderr.trim());
		if (!err.stdout && !err.stderr) parts.push(err.message ?? String(error));
		return { ok: false, output: parts.join("\n") };
	}
}

const LernstandParams = Type.Object({
	action: Type.Union(
		[
			Type.Literal("protokoll"),
			Type.Literal("slots"),
			Type.Literal("slot_binden"),
			Type.Literal("verdict"),
			Type.Literal("buchen"),
		],
		{
			description:
				"protokoll: show counted first attempts and excluded retries. slots: list today's marked Tagesplan lines for explicit matching. slot_binden: persist the chosen marker for a catalog theme. verdict: dry run — derive the result without writing. buchen: derive AND book via lernstand.py.",
		},
	),
	thema_id: Type.Optional(
		Type.String({ description: `Canonical theme ID from ${CATALOG_RELATIVE}. Required for verdict/buchen.` }),
	),
	concepts: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Optional scope: quiz concept tags belonging to this theme. Only their first attempts feed the verdict. Omit for a single-theme session (whole protocol).",
		}),
	),
	fehlerkategorie: Type.Optional(
		Type.Union(
			FEHLERKATEGORIEN.map((k) => Type.Literal(k)),
			{ description: "Mandatory when the derived verdict is 'again'. Values come from the vault's canonical list." },
		),
	),
	slot_id: Type.Optional(
		Type.String({
			description:
				"Slot marker copied verbatim from today's daily note task line (e.g. W35-R02), ONLY if a marker clearly covers this session's theme. Otherwise omit — never guess (A55). Format is validated here.",
		}),
	),
});

export default function (pi: ExtensionAPI) {
	pi.on("session_start", async (_event, ctx) => {
		restoreSession(ctx);
		persistSessionState(pi);
	});
	pi.on("session_tree", async (_event, ctx) => restoreSession(ctx));

	// Same hook md-log uses: capture every quiz record mechanically, then persist
	// it so /reload can rebuild the protocol from the session tree.
	pi.on("message_end", async (event) => {
		const message = event.message as { role?: string; toolName?: string; details?: Record<string, unknown> };
		if (message.role !== "toolResult" || message.toolName !== "quiz") return;
		const details = message.details ?? {};
		if (typeof details.passed !== "boolean") return;

		const stored: StoredQuizRecord = {
			passed: details.passed,
			shaky: details.shaky === true ? true : undefined,
			question: typeof details.question === "string" ? details.question : undefined,
			concept: typeof details.concept === "string" ? details.concept : undefined,
		};
		quizProtocol.push(stored);
		try {
			pi.appendEntry<StoredQuizRecord>(STATE_TYPE, stored);
		} catch {
			// Persistence is best-effort; never take the session down for it.
		}
	});

	pi.registerTool({
		name: "lernstand",
		label: "Lernstand Booking",
		description: [
			`Book the session's outcome into the vault's learning ledger (${LEDGER_RELATIVE}) — one row per touched catalog theme, method lehrer-einheit.`,
			"",
			"The verdict is deterministic: first attempts of this session's quiz records are scored with the A56 partition (any fail -> again; >half shaky -> hard; some shaky -> good; all clean -> easy, but never easy with fewer than 2 questions — A59). You do not choose the verdict and must not override it.",
			"",
			`Workflow at session end, per touched theme: check 'verdict' if the derivation matters to you, then 'buchen' once. thema_id must exist in ${CATALOG_RELATIVE} — an unknown theme (free topic) is refused without writing. fehlerkategorie is mandatory whenever the verdict comes out 'again'. slot_id only from a matching daily-note marker, else omitted.`,
			"",
			`Rules: ${BUCHUNGSREGELN_RELATIVE}. An aborted session books nothing — call this only after the close.`,
		].join("\n"),
		parameters: LernstandParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			try {
				if (params.action === "protokoll") {
					const first = firstAttempts(quizProtocol);
					const retries = quizProtocol.length - first.length;
					const lines = [
						`Quiz-Protokoll: ${quizProtocol.length} Aufzeichnung(en), davon ${first.length} Erstversuch(e), ${retries} Wiederholung(en) ausgeschlossen.`,
						...first.map((record, index) => {
							const grade = !record.passed ? "❌" : record.shaky ? "🟡" : "✅";
							return `  ${index + 1}. ${grade} ${record.concept?.trim() || record.question?.trim() || "(ohne Text)"}`;
						}),
					];
					return {
						content: [{ type: "text", text: lines.join("\n") }],
						details: { total: quizProtocol.length, first: first.length },
					};
				}

				if (params.action === "slots") {
					const daily = loadDailyNote(ctx.cwd);
					const lines = daily.candidates.map((candidate) => `  \`${candidate.slotId}\` ${candidate.line}`);
					return {
						content: [
							{
								type: "text",
								text:
									`Tagesplan-Marker für ${daily.date} (Sitzungsbeginn): ${lines.length}\n` +
									(lines.length ? lines.join("\n") : "Keine gültigen Slot-Marker gefunden. Nicht raten (A55)."),
							},
						],
						details: { date: daily.date, candidates: daily.candidates },
					};
				}

				if (!params.thema_id?.trim()) throw new Error(`thema_id ist erforderlich (Katalog-ID aus ${CATALOG_RELATIVE}).`);
				const themaId = params.thema_id.trim();
				if (params.slot_id && !SLOT_ID_REGEX.test(params.slot_id.trim())) {
					throw new Error(
						`slot_id "${params.slot_id}" hat ein ungültiges Format (erwartet: \`Www-(R|N)NN\`, z. B. W35-01 oder W35-R02). Keine passende Zeile in der Daily Note ⇒ Feld weglassen (A55) — nie raten.`,
					);
				}
				if (params.slot_id?.trim()) {
					const daily = loadDailyNote(ctx.cwd);
					if (!daily.candidates.some((candidate) => candidate.slotId === params.slot_id?.trim())) {
						throw new Error(
							`slot_id "${params.slot_id}" wurde in der Tagesplan-Sektion der Daily Note für ${daily.date} nicht gefunden. Feld weglassen (A55) — nie raten.`,
						);
					}
				}
				if (params.action === "slot_binden") {
					const ids = loadCatalogIds(ctx.cwd);
					if (!ids.has(themaId)) {
						return {
							content: [{ type: "text", text: `Freies Thema: "${themaId}" fehlt im Themen-Katalog (${CATALOG_RELATIVE}). Keine Slot-Bindung gespeichert.` }],
							details: { bound: false, reason: "freies-thema", thema_id: themaId },
							isError: true,
						};
					}
					if (!params.slot_id?.trim()) {
						delete sessionState.slotByThema[themaId];
					} else {
						sessionState.slotByThema[themaId] = params.slot_id.trim();
					}
					persistSessionState(pi);
					const slotId = sessionState.slotByThema[themaId] ?? "";
					return {
						content: [{ type: "text", text: slotId ? `Slot ${slotId} für ${themaId} vorgemerkt.` : `Keine Slot-Bindung für ${themaId} vorgemerkt (A55).` }],
						details: { bound: Boolean(slotId), thema_id: themaId, slot_id: slotId, date: sessionDate() },
					};
				}

				const attempts = scopedAttempts(firstAttempts(quizProtocol), params.concepts);
				const counts = countAttempts(attempts);
				const ergebnis = computeVerdict(counts);

				if (ergebnis === null) {
					throw new Error(
						"Keine quiz-Erstversuche in diesem Scope — nichts gemessen, keine Buchung (A39/E5-1). Gehört die Sitzung zu einem anderen Thema, den Scope über concepts setzen.",
					);
				}

				if (ergebnis === "again" && !params.fehlerkategorie) {
					throw new Error(
						`Verdikt 'again' benötigt eine fehlerkategorie (${FEHLERKATEGORIEN.join(", ")}) — Kategoriepflicht bei again, siehe ${BUCHUNGSREGELN_RELATIVE}.`,
					);
				}

				let katalogHinweis: string;
				try {
					const ids = loadCatalogIds(ctx.cwd);
					if (!ids.has(themaId)) {
						return {
							content: [
								{
									type: "text",
									text:
										`Freies Thema: "${themaId}" fehlt im Themen-Katalog (${CATALOG_RELATIVE}). Keine Buchung ins Lernstand-Ledger.\n\n` +
										"Sag dem Lernenden explizit, dass diese Sitzung nicht gebucht wurde — sie zählt nicht für Wiederholungen oder Bilanz, ist aber trotzdem gelernt.",
								},
							],
							details: { booked: false, reason: "freies-thema", thema_id: themaId },
							isError: true,
						};
					}
					katalogHinweis = `Thema im Katalog ✓`;
				} catch (error) {
					throw new Error(
						`Themen-Katalog nicht lesbar (${CATALOG_RELATIVE}): ${error instanceof Error ? error.message : String(error)} — ohne Katalog wird nicht gebucht.`,
					);
				}

				const slotId = params.slot_id?.trim() || sessionState.slotByThema[themaId];
				const quelle = buildSource(sessionStart, themaId);
				const derivation =
					`Verdikt (deterministisch, A56/A59): ${ergebnis} — ${countsSummary(counts)} · ${katalogHinweis}`;

				if (params.action === "verdict") {
					const previewArgs = buildCliArgs({
						themaId,
						ergebnis: ergebnis,
						quelle,
						slotId,
						fehlerkategorie: params.fehlerkategorie,
					});
					return {
						content: [{ type: "text", text: `${derivation}\n\nWürde gebucht werden mit:\n  python3 ${previewArgs.join(" ")}` }],
						details: { booked: false, ergebnis, quelle, counts },
					};
				}

				const args = buildCliArgs({
					themaId,
					ergebnis: ergebnis,
					quelle,
					slotId,
					fehlerkategorie: params.fehlerkategorie,
				});
				const run = runLernstandAdd(ctx.cwd, args);
				if (!run.ok) {
					return {
						content: [{ type: "text", text: `${derivation}\n\n${run.output}` }],
						details: { booked: false, ergebnis, quelle, counts, cliError: true },
						isError: true,
					};
				}

				const alreadyExisted = /uebersprungen|übersprungen/i.test(run.output);
				return {
					content: [
						{
							type: "text",
							text: alreadyExisted
								? `${derivation}\n\nKeine neue Zeile: ${run.output}`
								: `${derivation}\n\nGebucht: ${run.output}`,
						},
					],
					details: { booked: !alreadyExisted, ergebnis, quelle, counts },
				};
			} catch (error) {
				return {
					content: [
						{
							type: "text",
							text: `lernstand error: ${error instanceof Error ? error.message : String(error)}`,
						},
					],
					details: { booked: false, error: true },
					isError: true,
				};
			}
		},
	});
}

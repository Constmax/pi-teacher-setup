/**
 * Pure booking math for the vault's Lernstand ledger — no pi imports, no I/O.
 *
 * Everything here is deliberately side-effect-free so it can run under Node's
 * type stripping (`node file.ts`) for tests AND under jiti inside pi. The
 * deterministic rules implemented are the vault's own decisions:
 *
 * - A56 partition over first-attempt quiz verdicts:
 *     >=1 FAIL -> again | FAIL-free and >floor(N/2) SHAKY -> hard |
 *     FAIL-free and 1..floor(N/2) SHAKY -> good | all CLEAN -> easy
 * - A59: only first attempts count; a block of N=1 never books easy.
 * - A50: source key `lehrer:<datum>T<hhmm>#<thema_id>` — multi-topic source,
 *   discriminator mandatory.
 */

export interface QuizRecord {
	passed?: boolean;
	shaky?: boolean;
	question?: string;
	concept?: string;
}

export interface VerdictCounts {
	/** Number of counted (first) attempts. */
	n: number;
	/** Clean passes (passed, not shaky). */
	clean: number;
	/** Shaky passes (passed but weak reasoning). */
	shaky: number;
	/** Failed attempts. */
	fail: number;
}

export type Ergebnis = "easy" | "good" | "hard" | "again";

export const FEHLERKATEGORIEN = ["wissen", "verstaendnis", "subsumtion", "aufbau", "zeit"] as const;

/** Kanonischer Tagesplan-Marker (Mein Ordner/daily/_planung/buchungsregeln.md, A63). */
export const SLOT_ID_REGEX = /^W\d{2}-(R|N)?\d{2}$/;

export interface SlotCandidate {
	slotId: string;
	line: string;
}

/**
 * Extrahiert kanonische Inline-Slot-Marker ausschließlich aus dem Tagesplan.
 *
 * Der Marker muss vor dem `📅`-Datum der Aufgabenzeile stehen. Diese Funktion
 * entscheidet bewusst nicht, welche Zeile zu einem Thema gehört; das bleibt
 * eine ausdrückliche Modellentscheidung, damit A55 keine Vermutung bindet.
 */
export function parseSlotCandidates(markdown: string): SlotCandidate[] {
	const heading = /^## Tagesplan\s*$/m.exec(markdown);
	if (!heading) return [];

	const sectionStart = heading.index + heading[0].length;
	const nextSection = /^##\s+/m.exec(markdown.slice(sectionStart));
	const section = markdown.slice(sectionStart, nextSection ? sectionStart + nextSection.index : undefined);
	const candidates: SlotCandidate[] = [];
	const marker = /`(W\d{2}-(?:R|N)?\d{2})`/g;

	for (const rawLine of section.split("\n")) {
		const line = rawLine.trim();
		if (!/^- \[[ xX]\]\s+/.test(line)) continue;
		const dateIndex = line.indexOf("📅");
		if (dateIndex === -1) continue;
		marker.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = marker.exec(line)) !== null) {
			if (dateIndex !== -1 && match.index > dateIndex) continue;
			candidates.push({ slotId: match[1], line });
		}
	}
	return candidates;
}

/** Collapse case and whitespace so concept tags match across phrasings. */
export function normalizeIdentity(text: string): string {
	return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/** The strand a question tested: `concept` if present, else the question itself. */
export function recordIdentity(record: QuizRecord): string | null {
	const raw = record.concept?.trim() || record.question?.trim() || "";
	return raw ? normalizeIdentity(raw) : null;
}

/**
 * A59: only first attempts count. Group by identity, keep the first record of
 * each; every retry (healed Wiedervorlage) stays invisible to the verdict.
 */
export function firstAttempts(records: QuizRecord[]): QuizRecord[] {
	const seen = new Set<string>();
	const kept: QuizRecord[] = [];
	for (const record of records) {
		const id = recordIdentity(record);
		if (!id) continue;
		if (seen.has(id)) continue;
		seen.add(id);
		kept.push(record);
	}
	return kept;
}

export function countAttempts(attempts: QuizRecord[]): VerdictCounts {
	const counts: VerdictCounts = { n: attempts.length, clean: 0, shaky: 0, fail: 0 };
	for (const record of attempts) {
		if (!record.passed) counts.fail += 1;
		else if (record.shaky) counts.shaky += 1;
		else counts.clean += 1;
	}
	return counts;
}

/**
 * A56 partition, closed over all combinations; A59 caps a single-attempt
 * session at good. Returns null when nothing was measured — nothing measured,
 * nothing booked (A39/E5-1).
 */
export function computeVerdict(counts: VerdictCounts): Ergebnis | null {
	if (counts.n === 0) return null;
	if (counts.fail >= 1) return "again";

	const half = Math.floor(counts.n / 2);
	if (counts.shaky > half) return "hard";
	if (counts.shaky >= 1) return "good";
	return counts.n >= 2 ? "easy" : "good";
}

/** A50 source key: `lehrer:<datum>T<hhmm>#<thema_id>` (local time, sv-SE shape). */
export function buildSource(sessionStart: Date, themaId: string): string {
	const datum = sessionStart.toLocaleDateString("sv-SE");
	const hhmm = sessionStart.toLocaleTimeString("sv-SE").slice(0, 5);
	return `lehrer:${datum}T${hhmm}#${themaId}`;
}

/**
 * Parse theme IDs out of themen-katalog.md table rows: `| <id> | ... |`,
 * skipping header and separator rows. The catalog is closed vocabulary —
 * anything not listed here is a free topic and never gets booked.
 */
export function parseCatalogIds(markdown: string): Set<string> {
	const ids = new Set<string>();
	for (const rawLine of markdown.split("\n")) {
		const line = rawLine.trim();
		if (!line.startsWith("|")) continue;
		const cells = line.split("|").map((cell) => cell.trim());
		const id = cells[1] ?? "";
		// Skip empty cells, the header row, and separator rows (|---|---|).
		if (!id || id === "thema_id" || /^[-: ]+$/.test(id)) continue;
		ids.add(id);
	}
	return ids;
}

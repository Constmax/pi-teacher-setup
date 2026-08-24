/**
 * End-to-end check for extensions/lernstand/index.ts — WITHOUT launching an
 * interactive pi session:
 *
 *   1. Load the extension through the SAME loader pi uses (jiti + typebox
 *      alias), so the relative `.ts` import and parameter schema are exercised
 *      for real.
 *   2. Register it against a stub ExtensionAPI.
 *   3. Feed synthetic quiz toolResult events (the hook md-log uses too).
 *   4. Book against a sandbox vault (real themen-katalog.md + real
 *      lernstand.py, throwaway ledger) and assert rows, guards and errors.
 *
 * Run:  node tests/lernstand-tool.test.mjs
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const VAULT = path.resolve(import.meta.dirname, "../..");
const PI_PACKAGE =
	process.env.PI_PKG ??
	path.join(VAULT, "..", "..", "..", "opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent");
const PI_RESOLVED = fs.existsSync(PI_PACKAGE)
	? PI_PACKAGE
	: "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent";

// --- pi-equivalent jiti loader ----------------------------------------------

const requireFromPi = (await import("node:module")).createRequire(
	path.join(PI_RESOLVED, "package.json"),
);
// pi-ai ist ESM-only („exports“ ohne require-Zweig) — Entry aus package.json lesen.
const piAiEntry = path.join(PI_RESOLVED, "node_modules/@earendil-works/pi-ai", JSON.parse(
	fs.readFileSync(path.join(PI_RESOLVED, "node_modules/@earendil-works/pi-ai/package.json"), "utf8"),
).main ?? "dist/index.js");
const jitiModule = await import(
	pathToFileURL(path.join(PI_RESOLVED, "node_modules/jiti/lib/jiti.mjs")).href
);
const jiti = jitiModule.createJiti(import.meta.url, {
	moduleCache: false,
	alias: {
		typebox: requireFromPi.resolve("typebox"),
		"@earendil-works/pi-ai": piAiEntry,
		"@earendil-works/pi-coding-agent": path.join(PI_RESOLVED, "index.js"),
	},
});

let checks = 0;
async function check(name, fn) {
	await fn();
	checks += 1;
	console.log(`  ✅ ${name}`);
}

// --- sandbox vault -----------------------------------------------------------

const SANDBOX = fs.mkdtempSync("/tmp/pi-lernstand-e2e-");
fs.mkdirSync(path.join(SANDBOX, "daily/_planung"), { recursive: true });
fs.copyFileSync(path.join(VAULT, "daily/_planung/themen-katalog.md"), path.join(SANDBOX, "daily/_planung/themen-katalog.md"));
fs.copyFileSync(path.join(VAULT, "lernstand.py"), path.join(SANDBOX, "lernstand.py"));

function resetLedger() {
	fs.writeFileSync(
		path.join(SANDBOX, "daily/_planung/beruehrungen.tsv"),
		"id\tdatum\tthema_id\tmethode\tergebnis\tquelle\tslot_id\tunsicher\tfehlerkategorie\n",
	);
}
resetLedger();

function ledgerRows() {
	return fs
		.readFileSync(path.join(SANDBOX, "daily/_planung/beruehrungen.tsv"), "utf8")
		.split("\n")
		.filter((line) => line && !line.startsWith("id\t"));
}

// --- stub ExtensionAPI -------------------------------------------------------

const tools = {};
const handlers = {};
const persistedEntries = [];

const fakePi = {
	registerTool: (tool) => {
		tools[tool.name] = tool;
	},
	on: (event, fn) => {
		(handlers[event] ??= []).push(fn);
	},
	appendEntry: (type, data) => {
		persistedEntries.push({ type, data });
	},
};

async function feedQuiz(details) {
	for (const fn of handlers.message_end ?? []) {
		await fn({ message: { role: "toolResult", toolName: "quiz", details } });
	}
}

function makeCtx(branchEntries = []) {
	return {
		cwd: SANDBOX,
		hasUI: false,
		sessionManager: { getBranch: () => branchEntries },
	};
}

async function runTool(params, ctx = makeCtx()) {
	const result = await tools.lernstand.execute("test-call", params, undefined, undefined, ctx);
	const text = result.content.map((block) => block.text).join("\n");
	return { ...result, text };
}

// --- load the real extension through pi's own loader ------------------------

console.log("Lade .../extensions/lernstand/index.ts über pis jiti-Loader …");
const extension = await jiti.import(path.join(VAULT, ".pi/extensions/lernstand/index.ts"), { default: true });
assert.equal(typeof extension, "function", "Extension exportiert keine Default-Fabrik");

// Sibling extensions must still parse/load after the shaky edits.
await jiti.import(path.join(VAULT, ".pi/extensions/quiz.ts"), { default: true });
await jiti.import(path.join(VAULT, ".pi/extensions/md-log.ts"), { default: true });

extension(fakePi);
assert.ok(tools.lernstand, "lernstand-Tool nicht registriert");
assert.ok(handlers.message_end?.length === 1, "message_end-Hook fehlt");

// ------------------------------------------------------------------- tests

await check("protokoll: leerer Sessionstart ⇒ 0 Erstversuche", async () => {
	const result = await runTool({ action: "protokoll" });
	assert.match(result.text, /0 Erstversuch/);
});

await check("Quiz-Events werden mechanisch eingesammelt und persistiert", async () => {
	await feedQuiz({ passed: false, question: "Was setzt § 242 voraus?", concept: "Treu und Glauben" });
	await feedQuiz({ passed: true, question: "Wann liegt Wegnahme vor?", concept: "Wegnahme" });
	await feedQuiz({ passed: true, shaky: true, question: "Rechtsfolge bei Einwilligung?", concept: "Einwilligung" });
	assert.equal(persistedEntries.length, 3);

	const result = await runTool({ action: "protokoll" });
	assert.match(result.text, /3 Erstversuch/);
});

await check("verdict (Dry-Run): 1 ❌ ⇒ again, nichts geschrieben", async () => {
	const result = await runTool({ action: "verdict", thema_id: "str-at-06", fehlerkategorie: "wissen" });
	assert.match(result.text, /again/);
	assert.match(result.text, /Würde gebucht werden/);
	assert.equal(result.details.booked, false);
	assert.equal(ledgerRows().length, 0);
});

await check("buchen: Zeile mit Methode/Quelle/Kategorie im Ledger", async () => {
	const result = await runTool({
		action: "buchen",
		thema_id: "str-at-06",
		fehlerkategorie: "verstaendnis",
	});
	assert.equal(result.details.booked, true, result.text);
	assert.equal(result.details.ergebnis, "again");

	const rows = ledgerRows();
	assert.equal(rows.length, 1);
	const cells = rows[0].split("\t");
	assert.equal(cells[2], "str-at-06"); // thema_id
	assert.equal(cells[3], "lehrer-einheit"); // methode
	assert.equal(cells[4], "again"); // ergebnis (1 ❌ von 3)
	assert.match(cells[5], /^lehrer:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}#str-at-06$/); // A50
	assert.equal(cells[8], "verstaendnis"); // fehlerkategorie
});

await check("Idempotenz: zweite Buchung mit gleicher Quelle wird übersprungen", async () => {
	const result = await runTool({ action: "buchen", thema_id: "str-at-06", fehlerkategorie: "wissen" });
	assert.equal(result.details.booked, false);
	assert.match(result.text, /Keine neue Zeile/);
	assert.equal(ledgerRows().length, 1);
});

await check("Guard: again ohne fehlerkategorie bricht hart ab", async () => {
	resetLedger();
	await feedQuiz({ passed: true, question: "Neue Frage nach Reset?", concept: "Frisch" });
	const result = await runTool({ action: "buchen", thema_id: "str-at-06" });
	assert.equal(result.isError, true);
	assert.match(result.text, /fehlerkategorie/i);
	assert.equal(ledgerRows().length, 0);
});

await check("Paket E Nr. 4: Freies Thema ⇒ transparente Verweigerung ohne Zeile", async () => {
	await feedQuiz({ passed: true, question: "Kochfrage außerhalb des Katalogs?", concept: "Kochen" });
	const result = await runTool({ action: "buchen", thema_id: "gibt-es-nicht", fehlerkategorie: "wissen" });
	assert.equal(result.isError, true);
	assert.match(result.text, /Freies Thema/);
	assert.match(result.text, /nicht gebucht/);
	assert.equal(ledgerRows().length, 0);
});

await check("Guard: falsches Slot-Format wird abgelehnt (A55 statt raten)", async () => {
	const result = await runTool({ action: "verdict", thema_id: "str-at-06", slot_id: "W135-x1" });
	assert.equal(result.isError, true);
	assert.match(result.text, /ungültiges Format|weglassen \(A55\)/i);
});

await check("Gültiger Slot-Marker landet in der Zeile", async () => {
	await feedQuiz({ passed: true, question: "Slot-Frage?", concept: "Slot-Konzept" });
	await feedQuiz({ passed: true, question: "Slot-Frage zwei?", concept: "Slot-Konzept Zwei" });
	const result = await runTool({ action: "buchen", thema_id: "str-at-06", slot_id: "W35-R02", fehlerkategorie: "zeit" });
	assert.equal(result.details.booked, true, result.text);
	const cells = ledgerRows()[0].split("\t");
	assert.equal(cells[6], "W35-R02");
});

await check("Reload-Weg: Protokoll baut sich aus Session-Tree-Einträgen wieder auf", async () => {
	const branch = persistedEntries.map((entry) => ({
		type: "custom",
		customType: "ai-tutor-lernstand-quiz",
		data: entry.data,
	}));
	// Frische Extension-Instanz simulieren: Handler leeren und einmal neu
	// registrieren — danach die ursprünglichen Handler wiederherstellen.
	const gesichert = { ...handlers };
	for (const key of Object.keys(handlers)) delete handlers[key];
	extension({ ...fakePi });
	for (const fn of handlers.session_start) {
		await fn({}, makeCtx(branch));
	}
	const result = await runTool({ action: "protokoll" });
	assert.match(result.text, /\d+ Erstversuch/);
	assert.doesNotMatch(result.text, /0 Erstversuch/);
	for (const key of Object.keys(handlers)) delete handlers[key];
	Object.assign(handlers, gesichert);
});

/** Protokoll zwischen Szenarien leeren: Sessionstart mit leerem Branch. */
async function resetProtocol() {
	persistedEntries.length = 0;
	for (const fn of handlers.session_start ?? []) await fn({}, makeCtx());
}

await check("Verdikt-Mathematik über den Tool-Pfad: nur 🟡 bei N=2 ⇒ good", async () => {
	await resetProtocol();
	await feedQuiz({ passed: true, shaky: true, question: "Nur wackelig beantwortet?" });
	await feedQuiz({ passed: true, question: "Sauber beantwortet?" });
	const result = await runTool({ action: "verdict", thema_id: "str-at-06" });
	assert.match(result.text, /good/);
});

await check("Verdikt-Mathematik über den Tool-Pfad: N=1 sauber ⇒ good (nie easy)", async () => {
	await resetProtocol();
	await feedQuiz({ passed: true, question: "Einzelne saubere Frage?" });
	const result = await runTool({ action: "verdict", thema_id: "str-at-06" });
	assert.match(result.text, /good\b/);
	assert.doesNotMatch(result.text, /\beasy\b/);
});

await check("Verdikt-Mathematik über den Tool-Pfad: N=2 sauber ⇒ easy", async () => {
	await feedQuiz({ passed: true, question: "Zweite saubere Frage?" });
	const result = await runTool({ action: "verdict", thema_id: "str-at-06" });
	assert.match(result.text, /\beasy\b/);
});

await check("Keine Messung im Scope ⇒ Buchung verweigert (A39/E5-1)", async () => {
	const result = await runTool({ action: "buchen", thema_id: "str-at-06", concepts: ["existiert-nicht"] });
	assert.equal(result.isError, true);
	assert.match(result.text, /Keine quiz-Erstversuche/);
});

console.log(`\n${checks} Checks bestanden.`);
fs.rmSync(SANDBOX, { recursive: true, force: true });

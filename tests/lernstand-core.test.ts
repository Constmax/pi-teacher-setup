/**
 * Standalone checks for lernstand-core.ts — run directly with Node ≥ 23
 * (native type stripping):  node tests/lernstand-core.test.ts
 *
 * Covers the deterministic booking rules the vault decided:
 * A56 partition · A59 first-attempts & easy-gate · A50 source key ·
 * slot-marker format · catalog parsing.
 */

import assert from "node:assert/strict";
import {
	buildSource,
	computeVerdict,
	countAttempts,
	firstAttempts,
	parseCatalogIds,
	parseSlotCandidates,
	recordIdentity,
	SLOT_ID_REGEX,
} from "../extensions/lernstand/core.ts";

let checks = 0;
function check(name: string, fn: () => void): void {
	fn();
	checks += 1;
	console.log(`  ✅ ${name}`);
}

// ---------------------------------------------------------------- computeVerdict

check("A56/A59: keine Messung ⇒ null (nichts gebucht)", () => {
	assert.equal(computeVerdict(countAttempts([])), null);
});

check("A56-Regel 1: jede ❌ erzwingt again", () => {
	assert.equal(computeVerdict({ n: 3, clean: 2, shaky: 0, fail: 1 }), "again");
	assert.equal(computeVerdict({ n: 5, clean: 4, shaky: 0, fail: 1 }), "again");
});

check("A56-Regel 2: >⌊N/2⌋ 🟡 ⇒ hard", () => {
	// N=3, ⌊3/2⌋=1: 2 🟡 > 1
	assert.equal(computeVerdict({ n: 3, clean: 1, shaky: 2, fail: 0 }), "hard");
	// N=5, ⌊5/2⌋=2: 3 > 2
	assert.equal(computeVerdict({ n: 5, clean: 2, shaky: 3, fail: 0 }), "hard");
});

check("A56-Regel 3: 1 ≤ 🟡 ≤ ⌊N/2⌋ ⇒ good", () => {
	// N=2, ⌊2/2⌋=1: 1 ≤ 1
	assert.equal(computeVerdict({ n: 2, clean: 1, shaky: 1, fail: 0 }), "good");
	// N=4, ⌊4/2⌋=2: 2 ≤ 2
	assert.equal(computeVerdict({ n: 4, clean: 2, shaky: 2, fail: 0 }), "good");
});

check("A56-Regel 4 + A59-Gate: nur ✅ ⇒ easy ab N≥2", () => {
	assert.equal(computeVerdict({ n: 2, clean: 2, shaky: 0, fail: 0 }), "easy");
	assert.equal(computeVerdict({ n: 7, clean: 7, shaky: 0, fail: 0 }), "easy");
});

check("A59: N=1 bucht maximal good — nie easy", () => {
	assert.equal(computeVerdict({ n: 1, clean: 1, shaky: 0, fail: 0 }), "good");
});

check("❌ schlägt immer noch, egal wie viel 🟡 daneben liegt", () => {
	assert.equal(computeVerdict({ n: 4, clean: 1, shaky: 2, fail: 1 }), "again");
});

// ---------------------------------------------------------------- firstAttempts

const rec = (passed: boolean, opts: { shaky?: boolean; q?: string; c?: string } = {}) => ({
	passed,
	shaky: opts.shaky,
	question: opts.q ?? "Standardfrage?",
	concept: opts.c,
});

check("A59: Wiederholung desselben Konzepts zählt nicht — der Erstversuch schon", () => {
	const attempts = firstAttempts([
		rec(false, { c: "Zueignungsabsicht" }),
		rec(true, { c: "Zueignungsabsicht", q: "Andere Formulierung?" }),
		rec(true, { c: "Zueignungsabsicht" }),
	]);
	assert.equal(attempts.length, 1);
	assert.equal(attempts[0].passed, false);
});

check("Ohne concept ist die Frage die Identität", () => {
	const attempts = firstAttempts([
		rec(true, { q: "Was prüft § 242?" }),
		rec(false, { q: "Was prüft § 242?" }),
	]);
	assert.equal(attempts.length, 1);
	assert.equal(attempts[0].passed, true);
});

check("Verschiedene Konzepte zählen alle — Reihenfolge erhalten", () => {
	const attempts = firstAttempts([
		rec(true, { c: "Gewahrsam" }),
		rec(false, { c: "Wegnahme" }),
		rec(true, { c: "Zueignungsabsicht" }),
	]);
	assert.equal(attempts.length, 3);
	assert.deepEqual(attempts.map((r) => r.concept), ["Gewahrsam", "Wegnahme", "Zueignungsabsicht"]);
});

check("Konzept-Matching ignoriert Groß-/Kleinschreibung und Leerraum-Varianten", () => {
	assert.equal(recordIdentity(rec(true, { c: "  GEWAHRSAM   bruch " })), recordIdentity(rec(false, { c: "gewahrsam bruch" })));
});

// ---------------------------------------------------------------- buildSource

check("A50-Quelle: lehrer:<datum>T<hhmm>#<thema_id>, lokale Zeit", () => {
	// 2026-08-24, 14:09 lokal — als Date aus lokalen Komponenten gebaut.
	const start = new Date(2026, 7, 24, 14, 9, 0, 0);
	assert.equal(buildSource(start, "str-at-06"), "lehrer:2026-08-24T14:09#str-at-06");
});

check("Quelle trägt den Diskriminator zwingend (#thema_id)", () => {
	const source = buildSource(new Date(), "zr-sachenrecht-03");
	assert.match(source, /^lehrer:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}#zr-sachenrecht-03$/);
});

// ---------------------------------------------------------------- Slot-Regex

check("Slot-Marker: gültige Formen (A63)", () => {
	for (const id of ["W35-01", "W35-R02", "W35-N03", "W00-99"]) {
		assert.match(id, SLOT_ID_REGEX);
	}
});

check("Slot-Marker: ungültige Formen werden abgelehnt", () => {
	for (const id of ["w35-01", "W135-01", "W35-X01", "W35-1", "TP-zr-S2-planer-x-01", ""]) {
		assert.doesNotMatch(id, SLOT_ID_REGEX);
	}
});

check("Slot-Marker: nur Tagesplan-Marker vor dem Aufgabendatum werden extrahiert", () => {
	const note = `# 2026-08-31

## Tagesplan
- [ ] ÖffR ` + "`W35-03`" + ` Thema 📅 2026-08-31
- [ ] Marker nach Datum 📅 2026-08-31 ` + "`W35-04`" + `
Hinweis ohne Aufgabenzeile ` + "`W35-05`" + ` 📅 2026-08-31
- [ ] Aufgabenzeile ohne Datum ` + "`W35-06`" + `

## Fragen
- ` + "`W35-99`" + ` außerhalb des Tagesplans
`;
	assert.deepEqual(parseSlotCandidates(note), [{ slotId: "W35-03", line: "- [ ] ÖffR `W35-03` Thema 📅 2026-08-31" }]);
});

// ---------------------------------------------------------------- Katalog

const KATALOG = `# Themen-Katalog

| thema_id | thema | rechtsgebiet | phase |
|---|---|---|---|
| zr-bgb-at-01 | Rechtsgeschäft | zivilrecht | 2 |
| str-at-06 | Versuch | strafrecht | 2 |
ohne Pipe gehört hier nicht hin
`;

check("Katalog-Parser: IDs raus, Header/Separator/Rauschen nicht", () => {
	const ids = parseCatalogIds(KATALOG);
	assert.ok(ids.has("zr-bgb-at-01"));
	assert.ok(ids.has("str-at-06"));
	assert.equal(ids.size, 2);
	assert.ok(!ids.has("thema_id"));
	assert.ok(!ids.has("---"));
});

console.log(`\n${checks} Checks bestanden.`);

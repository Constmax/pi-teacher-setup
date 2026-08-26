import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/**
 * gesetze-mcp für pi-Sessions.
 *
 * pi lädt kein `.mcp.json` — diese Extension registriert dieselben vier Tools
 * wie der stdio-MCP-Server (`hole_normen`, `suche_normen`, `liste_normen`,
 * `gesetze`), aber direkt über die gemeinsame Query-Schicht
 * (`Sonstiges/gesetze-mcp/query.py`). Die SQLite-DB wird nur gelesen; der
 * Server-Code bleibt unangetastet, damit Claude Code / OpenCode über den
 * MCP-Layer und pi über hier exakt dasselbe Datenbackend ansprechen.
 *
 * Python-Bridge: Ein `-c`-Skript bekommt Op + Argumente als JSON auf argv[1]
 * und antwortet mit JSON auf stdout — kein Shell-Quoting, keine Tempdateien.
 */

const EXT_DIR = path.dirname(fileURLToPath(import.meta.url));
const VAULT_ROOT = path.resolve(EXT_DIR, "..", "..", "..");
const SERVER_DIR = path.join(VAULT_ROOT, "Sonstiges", "gesetze-mcp");
const VENV_PYTHON = path.join(VAULT_ROOT, ".venv-gesetze", "bin", "python3");

function pythonBin(): string {
	return fs.existsSync(VENV_PYTHON) ? VENV_PYTHON : "python3";
}

const BRIDGE_SCRIPT = `
import sys, json
sys.path.insert(0, sys.argv[2])
import query
req = json.loads(sys.argv[1])
print(json.dumps(getattr(query, req["op"])(**req["args"]), ensure_ascii=False))
`;

async function queryDb(op: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
	const result = await pi.exec(
		pythonBin(),
		["-c", BRIDGE_SCRIPT, JSON.stringify({ op, args }), SERVER_DIR],
		{ signal, timeout: 15_000 },
	);
	if (result.code !== 0) {
		const err = result.stderr.trim() || `exit ${result.code}`;
		if (err.includes("Gesetzesdatenbank nicht gefunden")) {
			throw new Error(
				"Gesetzesdatenbank fehlt (.venv-gesetze + Sonstiges/gesetze-mcp/data/gesetze.db). " +
					"Aufbau: cd Sonstiges/gesetze-mcp && ../../.venv-gesetze/bin/python3 importer.py — siehe Sonstiges/gesetze-mcp/README.md.",
			);
		}
		throw new Error(`gesetze-DB-Abfrage fehlgeschlagen: ${err.split("\n").slice(-3).join("\n")}`);
	}
	try {
		return JSON.parse(result.stdout);
	} catch {
		throw new Error("Ungültiges JSON aus der gesetze-Bridge — bitte Extension/Server-Version prüfen.");
	}
}

/* ---------- Formatierung (LLM-Text) ---------- */

function formatNorm(r: Record<string, unknown>): string {
	if (!r.gefunden) return `✗ ${r.zitat}: ${r.fehler}`;
	const titel = r.titel ? ` — ${r.titel}` : "";
	const absatz = r.angefragter_absatz != null ? ` (abgefragt: Absatz ${r.angefragter_absatz})` : "";
	const text =
		(typeof r.text === "string" && r.text.trim()) ||
		(Array.isArray(r.absaetze) ? r.absaetze.map((a) => (a as { text?: string }).text ?? "").join("\n") : "") ||
		"(kein Text)";
	return `${r.enbez}${titel} [${r.gesetz}]${absatz}\n${text}`;
}

function formatTreffer(t: Record<string, unknown>): string {
	const titel = t.titel ? ` — ${t.titel}` : "";
	return `${t.gesetz_abk} ${t.nr}${titel}\n  ${String(t.ausschnitt).replace(/>>|<</g, "")}`;
}

function limitListe(items: unknown[], cap: number): { zeilen: unknown[]; hinweis: string } {
	if (items.length <= cap) return { zeilen: items, hinweis: "" };
	return { zeilen: items.slice(0, cap), hinweis: `\n(… ${items.length - cap} weitere — Bereich eingrenzen)` };
}

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "hole_normen",
		label: "Normen nachschlagen",
		description:
			"Lädt deutsche Bundesgesetz-Normen im amtlichen Wortlaut per Zitat aus der lokalen Gesetzesdatenbank " +
			"(24 Kern-Gesetze: BGB, StGB, StPO, GG, ZPO, VwGO u. a.). Batch-fähig; ein Ergebnis pro Eingabe-Zitat, " +
			"Reihenfolge bleibt erhalten. Zitatformate z. B. '§ 823 I BGB', 'Art 229 § 6 EGBGB', '§ 242 StGB'.",
		promptSnippet: "Amtliche Normtexte per Zitat lokal nachschlagen (BGB/StGB/GG/…), statt Web-Suche",
		promptGuidelines: [
			"Benutze hole_normen, wenn der Wortlaut einer Bundesnorm im Chat oder in einer Klausur-Analyse gebraucht wird — nicht web_search.",
		],
		parameters: Type.Object({
			zitate: Type.Array(Type.String(), {
				description: "Norm-Zitate, z. B. ['§ 823 I BGB', '§ 242 StGB']",
				minItems: 1,
			}),
		}),
		async execute(_toolCallId, params, signal) {
			const ergebnisse = (await queryDb("hole_normen", { zitate: params.zitate }, signal)) as Record<string, unknown>[];
			return {
				content: [{ type: "text", text: ergebnisse.map(formatNorm).join("\n\n") }],
				details: { ergebnisse },
			};
		},
	});

	pi.registerTool({
		name: "suche_normen",
		label: "Gesetze durchsuchen",
		description:
			"Volltextsuche (FTS5) über alle importierten Bundesgesetze. Kein Stemming — nur exakte Wortformen; " +
			"Präfix-Suche mit '*' (z. B. 'Verkehrspflicht*'). Optional auf ein Gesetz eingrenzbar.",
		promptSnippet: "Volltextsuche in Bundesgesetztexten (FTS5, exakte Wortformen)",
		parameters: Type.Object({
			query: Type.String({ description: "FTS5-Ausdruck, z. B. 'Zueignungsabsicht' oder 'Sorgfalt*'"}),
			gesetz: Type.Optional(Type.String({ description: "Auf eine Abkürzung eingrenzen, z. B. 'BGB'"})),
			limit: Type.Optional(Type.Number({ description: "Max. Treffer (Default 15)"})),
		}),
		async execute(_toolCallId, params, signal) {
			const treffer = (await queryDb(
				"suche_normen",
				{ query: params.query, gesetz: params.gesetz ?? null, limit: params.limit ?? 15 },
				signal,
			)) as Record<string, unknown>[];
			if (!treffer.length) {
				return { content: [{ type: "text", text: "Keine Treffer." }], details: { treffer } };
			}
			return {
				content: [{ type: "text", text: treffer.map(formatTreffer).join("\n\n") }],
				details: { treffer },
			};
		},
	});

	pi.registerTool({
		name: "liste_normen",
		label: "Normen auflisten",
		description:
			"Listet Normen eines Gesetzes im Nummernbereich auf (nur Überschriften, kein Volltext) — " +
			"gut zum Orientieren, bevor einzelne Normen per hole_normen geladen werden.",
		promptSnippet: "Nummernbereich eines Gesetzes überblicken (ohne Volltext)",
		parameters: Type.Object({
			gesetz: Type.String({ description: "Gesetz-Abkürzung, z. B. 'StGB'" }),
			von: Type.Optional(Type.Number({ description: "Erste Nummer (inklusiv)" })),
			bis: Type.Optional(Type.Number({ description: "Letzte Nummer (inklusiv)" })),
		}),
		async execute(_toolCallId, params, signal) {
			const normen = (await queryDb(
				"liste_normen",
				{ gesetz: params.gesetz, von: params.von ?? null, bis: params.bis ?? null },
				signal,
			)) as Record<string, unknown>[];
			if (!normen.length) {
				return {
					content: [{ type: "text", text: `Keine Normen für ${params.gesetz} im angegebenen Bereich.` }],
					details: { normen },
				};
			}
			const { zeilen, hinweis } = limitListe(normen, 300);
			const text = zeilen.map((n) => {
				const r = n as Record<string, unknown>;
				return r.titel ? `${r.enbez} — ${r.titel}` : r.enbez;
			}).join("\n");
			return { content: [{ type: "text", text: text + hinweis }], details: { normen } };
		},
	});

	pi.registerTool({
		name: "gesetze",
		label: "Gesetze anzeigen",
		description:
			"Zeigt alle in der lokalen Datenbank verfügbaren Bundesgesetze mit Abkürzung, Titel, " +
			"amtlichem Änderungsstand und Normenzahl.",
		promptSnippet: "Verfügbare Gesetze + Datenstand der lokalen Gesetzes-DB",
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, signal) {
			const liste = (await queryDb("gesetze", {}, signal)) as Record<string, unknown>[];
			const text = liste
				.map((g) => {
					const stand = g.stand ? ` · Stand ${g.stand}` : "";
					return `${g.abk}: ${g.anzahl_normen} Normen — ${g.titel}${stand}`;
				})
				.join("\n");
			return { content: [{ type: "text", text }], details: { gesetze: liste } };
		},
	});
}

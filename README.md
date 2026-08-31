# pi teacher setup

A one-to-one AI tutor setup for [pi](https://github.com/badlogic/pi-mono) (pi coding agent): a `teach` skill plus supporting extensions that turn pi into a structured learning companion with persistent session notes and graded quizzes.

## What's inside

| Path | Purpose |
|---|---|
| `skills/teach/SKILL.md` | The tutor skill: probes understanding, plans a dependency path, teaches one reasoning step at a time with graded quizzes |
| `skills/yt-transcript/SKILL.md` | Fetch YouTube transcripts to work through video courses |
| `extensions/md-log.ts` | Persists each session as a Markdown note (with Mermaid validation) |
| `extensions/quiz.ts` | Renders graded comprehension probes in the TUI |
| `extensions/guard.ts` | Session guards |
| `extensions/subagent/` | Subagent delegation support |
| `learner/profile.example.md` | Template for the per-learner profile |

## Setup

1. Copy this folder as `.pi/` into your working directory (project-local) or adapt paths for `~/.pi/`.
2. `learner/profile.example.md` is an unused template — nothing reads `profile.md` at runtime. In the JuraExamenVault setup the learner profile is deliberately **not** adopted: computed state comes from `lernstand.py kontext`, qualitative observations live in `Mein Ordner/daily/_planung/lehrer-notizen/<thema_id>.md` (A65).
3. Start a session with `/skill:teach <topic>`.
4. Immediately after `mdlog start`, call `lernstand` with `action: "slots"`, choose a clearly matching marker, and persist it with `action: "slot_binden"`; leave it empty when no unambiguous marker exists (A55). At session close, book the outcome per touched catalog theme with the `lernstand` tool — it derives the verdict deterministically from the session's quiz records and calls `lernstand.py add --methode lehrer-einheit`. Free topics (not in the catalog) are refused transparently.

## Notes

- Session notes are written to whatever `LOG_ROOT` is set to in `extensions/md-log.ts`. In the JuraExamenVault install that is `Mein Ordner/Sessions`; change the one constant to move them.
- The `lernstand` tool resolves every planning file it reads or names from `PLANUNG_ROOT` in `extensions/lernstand/index.ts` — `Mein Ordner/daily/_planung` in this vault, matching the paths `lernstand.py` hardcodes. Same rule as `LOG_ROOT`: one constant, no scattered literals. `tests/lernstand-tool.test.mjs` deliberately spells the folder out again instead of importing it, so a stale prefix fails the test rather than hiding behind it.
- `mdlog append` writes Markdown byte for byte and rejects two shapes rather than saving them: a Mermaid fence without a diagram type on its first line, and a paragraph that strings three or more sentence-initial enumerators (`(1) … (2) … (3) …`) through running text — a list the model flattened on the way into the note. Statute citations like `§ 320 (1) BGB` do not trip it, and lists, tables, quotes, headings and code are never checked. The rule the guard enforces is written out in `skills/teach/SKILL.md` under "The chat is prose. The note is a document."
- The booking verdict follows the vault's A56 partition over first attempts only (A59): any fail → again · >half shaky → hard · some shaky → good · all clean → easy, never easy below two questions. `quiz` records a third state (`shaky`) so weak-but-right answers are not conflated with fails.
- Tests (no interactive pi session needed):

  ```bash
  node tests/lernstand-core.test.ts      # pure booking math
  node tests/lernstand-tool.test.mjs     # loads the extension through pi's jiti loader, books into a sandbox
  node tests/md-log.test.mjs             # Markdown preservation, the two append guards, quiz-record layout
  ```

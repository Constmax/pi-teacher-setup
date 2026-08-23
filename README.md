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
2. Create your own `learner/profile.md` from `learner/profile.example.md` — it is read at the start of every teach session and updated after each one.
3. Start a session with `/skill:teach <topic>`.

## Notes

- `learner/profile.md` is personal and git-ignored; only the example template is versioned.
- Session notes are written to a `Lernen/` folder next to your project.

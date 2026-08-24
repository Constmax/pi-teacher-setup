import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/**
 * Comprehension-probe recorder.
 *
 * The tutor asks questions itself, in its own prose (one clean message,
 * learner's language, LaTeX where needed). This tool has exactly one job:
 * record the tutor's semantic grading decision so the outcome is structured
 * and lands in the session log. It never presents content and never parses
 * answers — judgement belongs to the tutor, not to string matching.
 *
 * Two surfaces, deliberately different:
 * - The visible result (what he reads in chat) is minimal. PASS is one line.
 *   No praise, no restatement, no explanation of a correct answer.
 * - `details` carries the full record. md-log renders the session note from it:
 *   question, his answer, the verdict, the correction, and the feedback line.
 *   That is why `question` and `learnerAnswer` are required — without them the
 *   note has grades attached to nothing.
 *
 * `feedback` exists only for the note. It is deliberately unreachable from the
 * visible result: that is what stops it from turning back into chat praise.
 */

const QuizParams = Type.Object({
	passed: Type.Boolean({
		description:
			"Tutor's semantic judgement. True ONLY if his reasoning shows he understands the tested point. A correct choice with absent, lucky, or hand-wavy reasoning is not a pass — it marks the ceiling, not the floor.",
	}),
	shaky: Type.Optional(
		Type.Boolean({
			description:
				"The answer was right but the reasoning was weak, lucky, or hand-wavy. Confirm the gap once in chat, then record passed: true with shaky: true — that grades the attempt as shaky for the session's deterministic booking verdict instead of conflating it with a fail. Omit for a clean pass.",
		}),
	),
	question: Type.String({
		description:
			"The question exactly as you asked it. Required: the session note is built from this record, so a missing question leaves an answer attached to nothing.",
	}),
	learnerAnswer: Type.String({
		description:
			"His answer AND his reasoning, condensed. The reasoning is what you graded. Required — it is his side of the note record.",
	}),
	correctAnswer: Type.Optional(
		Type.String({
			description:
				"The correct answer. Shown to him only on a fail, where it is the correction. Omit on a pass — he does not need to be told he was right twice.",
		}),
	),
	explanation: Type.Optional(
		Type.String({
			description:
				"Only when the correction needs more than the bare correct answer: name the misconception and fix it. One short paragraph, maximum. Never sent on a pass.",
		}),
	),
	feedback: Type.Optional(
		Type.String({
			description:
				"One line, for the session note only — he never sees it in chat. What his answer showed: the misconception behind a wrong one, or what a right one actually establishes. Not praise.",
		}),
	),
	concept: Type.Optional(
		Type.String({ description: "The prerequisite strand/concept this question tested." }),
	),
	options: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Only if you actually showed him a fixed set of options. Free response is the default; omit this field for it. Recorded for audit, never displayed.",
		}),
	),
});

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "quiz",
		label: "Quiz",
		description: [
			"Record the outcome of a comprehension probe after judging his answer semantically. You ask the question yourself in plain prose — this tool does not render questions.",
			"",
			"Use quiz for every gradable question (a question with a definite right answer), in probing and in teaching alike. Never use ask_user_question for those; reserve it for genuine no-right-answer forks.",
			"",
			"Grading: the reasoning is the grade, not the answer. Three states: clean pass (sound reasoning) · right answer with weak or lucky reasoning = shaky — confirm once before building on it, then record passed: true, shaky: true · wrong or missing understanding = passed: false.",
			"",
			"What he sees is deliberately minimal. A pass renders as one line and nothing else — do not add praise or a restatement of why he was right, in this tool or in your next message. A fail renders as the verdict plus your correction, once; do not say the correction again afterwards in prose.",
			"",
			"`feedback` is the exception: it never reaches the chat, only the session note. Send one line on every call, pass or fail — what the answer established, or the misconception behind it.",
			"",
			"Free response is the default. Ask an open question and grade the reasoning. Only supply `options` when a fixed set genuinely helps — and then build them, don't audit them:",
			"1. Every option is a bare claim. Zero justification anywhere. The number-one giveaway is the correct option carrying its own reasoning ('… because it preserves X') while the distractors are bare. All 'why' goes in `explanation`, which he only sees after answering.",
			"2. Write the correct claim first, then mutate it into each distractor: take one specific misconception or easily-confused neighbour and state what someone holding it would claim — same skeleton, same grain size, same register. Parallelism then falls out by construction.",
			"3. Each distractor must be a real error he might actually make (so which one he picks is diagnostic), yet unambiguously wrong on the intended reading. Tempting, not tricky.",
			"4. No asymmetric bolding. Never bold the key term in the correct option only. Bold the parallel term in every option, or bold nothing.",
			"If, reading the finished set cold, you can still tell which is right without knowing the material, you skipped rule 1 or 2 — regenerate the set, don't patch it.",
		].join("\n"),
		parameters: QuizParams,

		async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
			// A pass is one line. Anything more is the bloat this tool exists to avoid.
			if (params.passed) {
				return {
					content: [{ type: "text", text: "**Quiz result: PASS**" }],
					details: { ...params },
				};
			}

			const parts = ["**Quiz result: REVIEW**"];
			if (params.correctAnswer?.trim()) parts.push(`Correct: ${params.correctAnswer.trim()}`);
			if (params.explanation?.trim()) parts.push(params.explanation.trim());

			return {
				content: [{ type: "text", text: parts.join("\n\n") }],
				details: { ...params },
			};
		},
	});
}

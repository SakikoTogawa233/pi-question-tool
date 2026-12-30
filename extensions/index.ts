/**
 * pi-question-tool — interactive question & questionnaire tools for pi.
 *
 * Registers two tools the LLM can call to ask the user for structured input:
 *
 *   question      — a single question with an option list (plus a free-text
 *                   "Type something." fallback).
 *   questionnaire — one or more questions, with a tab bar for navigating
 *                   between questions and a summary submit screen.
 *
 * Both tools build a full custom TUI via `ctx.ui.custom()` in TUI mode, fall
 * back to `ctx.ui.select()` / `ctx.ui.input()` when `ctx.mode === "rpc"` and
 * `ctx.hasUI` is true, and return the selected answers to the model.
 *
 * Install:  pi install npm:pi-question-tool
 * Try it:   pi -e ./extensions/index.ts
 *
 * The implementation is adapted from the official pi extension examples
 * (`examples/extensions/question.ts` and `questionnaire.ts`).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	Editor,
	type EditorTheme,
	Key,
	matchesKey,
	Text,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";

// ===========================================================================
// Shared helpers
// ===========================================================================

/** Render helper shared by both tools: word-wrap a string with an ANSI prefix. */
function makeWrappers(renderWidth: number) {
	function addWrapped(lines: string[], text: string) {
		lines.push(...wrapTextWithAnsi(text, renderWidth));
	}
	function addWrappedWithPrefix(lines: string[], prefix: string, text: string) {
		const prefixWidth = visibleWidth(prefix);
		if (prefixWidth >= renderWidth) {
			addWrapped(lines, prefix + text);
			return;
		}
		const wrapped = wrapTextWithAnsi(text, renderWidth - prefixWidth);
		const continuationPrefix = " ".repeat(prefixWidth);
		for (let i = 0; i < wrapped.length; i++) {
			lines.push(`${i === 0 ? prefix : continuationPrefix}${wrapped[i]}`);
		}
	}
	return { addWrapped, addWrappedWithPrefix };
}

const OTHER_OPTION_LABEL = "Type something.";
const OPTION_MATCH_NONE = -1;
const OPTION_MATCH_AMBIGUOUS = -2;

type RpcOption = OptionWithDesc & { value?: string };

function formatRpcOption(opt: OptionWithDesc, index: number, prefix = `${index + 1}. `): string {
	const labeled = `${prefix}${opt.label}`;
	return opt.description ? `${labeled} - ${opt.description}` : labeled;
}

function buildRpcChoices(options: RpcOption[]): string[] {
	// Reserve every option's raw and trimmed label/value so no displayed choice
	// can collide with another option's bare label, value, or formatted choice.
	const owners = new Map<string, Set<number>>();
	const addOwner = (key: string, index: number) => {
		let set = owners.get(key);
		if (!set) {
			set = new Set<number>();
			owners.set(key, set);
		}
		set.add(index);
	};
	for (let i = 0; i < options.length; i++) {
		const opt = options[i];
		for (const raw of [opt.label, opt.value]) {
			if (raw !== undefined) {
				addOwner(raw, i);
				addOwner(raw.trim(), i);
			}
		}
	}

	const tryFormatAll = (makePrefix: (i: number) => string): string[] | null => {
		const choices: string[] = [];
		const used = new Set<string>();
		for (let i = 0; i < options.length; i++) {
			const candidate = formatRpcOption(options[i], i, makePrefix(i));
			for (const key of [candidate, candidate.trim()]) {
				if (used.has(key)) return null;
				const keyOwners = owners.get(key);
				if (keyOwners && (keyOwners.size > 1 || !keyOwners.has(i))) return null;
			}
			choices.push(candidate);
			used.add(candidate);
			used.add(candidate.trim());
		}
		return choices;
	};

	const prefixes: Array<(i: number) => string> = [
		(i) => `${i + 1}. `,
		(i) => `[${i + 1}] `,
		(i) => `#${i + 1}: `,
	];
	for (const makePrefix of prefixes) {
		const result = tryFormatAll(makePrefix);
		if (result) return result;
	}
	let suffix = 2;
	while (true) {
		const result = tryFormatAll((i) => `[${i + 1}#${suffix}] `);
		if (result) return result;
		suffix++;
	}
}

function canUseRpcUI(ctx: ExtensionContext): boolean {
	return ctx.mode === "rpc" && ctx.hasUI;
}

function pickRpcOtherChoice(options: RpcOption[], choices: string[]): string {
	const reserved = new Set<string>();
	for (let i = 0; i < options.length; i++) {
		const opt = options[i];
		for (const candidate of [choices[i], opt.label, opt.value]) {
			if (candidate !== undefined) {
				reserved.add(candidate);
				reserved.add(candidate.trim());
			}
		}
	}
	if (!reserved.has(OTHER_OPTION_LABEL)) return OTHER_OPTION_LABEL;
	const base = `${OTHER_OPTION_LABEL} (custom)`;
	if (!reserved.has(base)) return base;
	let suffix = 2;
	while (reserved.has(`${OTHER_OPTION_LABEL} (custom ${suffix})`)) {
		suffix++;
	}
	return `${OTHER_OPTION_LABEL} (custom ${suffix})`;
}

function findRpcOptionMatches(
	options: RpcOption[],
	choices: string[],
	candidate: string,
	trimOptions: boolean,
): number[] {
	const matches = new Set<number>();
	const norm = (s: string) => (trimOptions ? s.trim() : s);
	for (let i = 0; i < options.length; i++) {
		const opt = options[i];
		if (
			norm(choices[i]) === candidate ||
			norm(opt.label) === candidate ||
			(opt.value !== undefined && norm(opt.value) === candidate)
		) {
			matches.add(i);
		}
	}
	return Array.from(matches);
}

function resolveRpcOptionIndex(options: RpcOption[], choices: string[], rawChoice: string): number {
	const exactMatches = findRpcOptionMatches(options, choices, rawChoice, false);
	if (exactMatches.length === 1) return exactMatches[0];
	if (exactMatches.length > 1) return OPTION_MATCH_AMBIGUOUS;

	const trimmedMatches = findRpcOptionMatches(options, choices, rawChoice.trim(), true);
	if (trimmedMatches.length === 1) return trimmedMatches[0];
	if (trimmedMatches.length > 1) return OPTION_MATCH_AMBIGUOUS;
	return OPTION_MATCH_NONE;
}

async function promptRpcChoice<T extends RpcOption>(
	ctx: ExtensionContext,
	title: string,
	options: T[],
	allowOther: boolean,
	signal: AbortSignal | undefined,
): Promise<{ option: T; wasCustom: false; index: number } | { answer: string; wasCustom: true } | null> {
	const choices = buildRpcChoices(options);
	const otherChoice = allowOther ? pickRpcOtherChoice(options, choices) : undefined;
	if (otherChoice !== undefined) {
		choices.push(otherChoice);
	}
	if (choices.length === 0) return null;

	const choice = await ctx.ui.select(title, choices, { signal });
	if (typeof choice !== "string") return null;

	const trimmed = choice.trim();
	if (!trimmed) return null;

	// otherChoice is guaranteed disjoint from every option's formatted choice,
	// label, and value (both raw and trimmed).
	if (otherChoice !== undefined && trimmed === otherChoice) {
		// Empty placeholder lets RPC frontends pair this follow-up input with the sentinel choice.
		const input = await ctx.ui.input(title, "", { signal });
		const custom = typeof input === "string" ? input.trim() : "";
		if (!custom) return null;
		return { answer: custom, wasCustom: true };
	}

	// Match exact untrimmed values across all formats before trimmed fallback,
	// and cancel on collisions instead of silently picking the wrong option.
	const matchedIndex = resolveRpcOptionIndex(options, choices, choice);
	if (matchedIndex >= 0) {
		return { option: options[matchedIndex], wasCustom: false, index: matchedIndex + 1 };
	}
	if (matchedIndex === OPTION_MATCH_AMBIGUOUS || !allowOther) return null;
	return { answer: trimmed, wasCustom: true };
}

// ===========================================================================
// question tool — single question, options + free text
// ===========================================================================

interface OptionWithDesc {
	label: string;
	description?: string;
}

type DisplayOption = OptionWithDesc & { isOther?: boolean };

interface QuestionDetails {
	question: string;
	options: string[];
	answer: string | null;
	wasCustom?: boolean;
}

const OptionSchema = Type.Object({
	label: Type.String({ description: "Display label for the option" }),
	description: Type.Optional(Type.String({ description: "Optional description shown below label" })),
});

const QuestionParams = Type.Object({
	question: Type.String({ description: "The question to ask the user" }),
	options: Type.Array(OptionSchema, { description: "Options for the user to choose from" }),
});

// ===========================================================================
// questionnaire tool — single or multiple questions, tab navigation
// ===========================================================================

interface QuestionOption {
	value: string;
	label: string;
	description?: string;
}

type RenderOption = QuestionOption & { isOther?: boolean };

interface QuestionItem {
	id: string;
	label: string;
	prompt: string;
	options: QuestionOption[];
	allowOther: boolean;
}

interface Answer {
	id: string;
	value: string;
	label: string;
	wasCustom: boolean;
	index?: number;
}

interface QuestionnaireResult {
	questions: QuestionItem[];
	answers: Answer[];
	cancelled: boolean;
}

const QuestionOptionSchema = Type.Object({
	value: Type.String({ description: "The value returned when selected" }),
	label: Type.String({ description: "Display label for the option" }),
	description: Type.Optional(Type.String({ description: "Optional description shown below label" })),
});

const QuestionSchema = Type.Object({
	id: Type.String({ description: "Unique identifier for this question" }),
	label: Type.Optional(
		Type.String({
			description: "Short contextual label for tab bar, e.g. 'Scope', 'Priority' (defaults to Q1, Q2)",
		}),
	),
	prompt: Type.String({ description: "The full question text to display" }),
	options: Type.Array(QuestionOptionSchema, { description: "Available options to choose from" }),
	allowOther: Type.Optional(Type.Boolean({ description: "Allow 'Type something' option (default: true)" })),
});

const QuestionnaireParams = Type.Object({
	questions: Type.Array(QuestionSchema, { description: "Questions to ask the user" }),
});

function questionnaireErrorResult(
	message: string,
	questions: QuestionItem[] = [],
): { content: { type: "text"; text: string }[]; details: QuestionnaireResult } {
	return {
		content: [{ type: "text", text: message }],
		details: { questions, answers: [], cancelled: true },
	};
}

// ===========================================================================
// Extension entry point
// ===========================================================================

export default function (pi: ExtensionAPI) {
	// ----- question ---------------------------------------------------------

	pi.registerTool({
		name: "question",
		label: "Question",
		description:
			"Ask the user a question and let them pick from options. Use when you need user input to proceed.",
		parameters: QuestionParams,
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const useRpc = canUseRpcUI(ctx);
			if (ctx.mode !== "tui" && !useRpc) {
				return {
					content: [{ type: "text", text: "Error: UI not available (running in non-interactive mode)" }],
					details: {
						question: params.question,
						options: params.options.map((o) => o.label),
						answer: null,
					} as QuestionDetails,
				};
			}

			if (params.options.length === 0) {
				return {
					content: [{ type: "text", text: "Error: No options provided" }],
					details: { question: params.question, options: [], answer: null } as QuestionDetails,
				};
			}

			const allOptions: DisplayOption[] = [...params.options, { label: OTHER_OPTION_LABEL, isOther: true }];

			let result: { answer: string; wasCustom: boolean; index?: number } | null;
			if (useRpc) {
				const picked = await promptRpcChoice(ctx, params.question, params.options, true, signal);
				result = picked
					? picked.wasCustom
						? picked
						: { answer: picked.option.label, wasCustom: false, index: picked.index }
					: null;
			} else {
				// Hide the working spinner while the question UI is open: a tall custom UI
				// pushes the spinner above the viewport, and its 80ms ticks trigger a full
				// screen redraw each time (pi-tui #4785) — visible as violent flicker.
				ctx.ui.setWorkingVisible(false);
				result = await ctx.ui
					.custom<{ answer: string; wasCustom: boolean; index?: number } | null>(
					(tui, theme, _kb, done) => {
					let optionIndex = 0;
					let editMode = false;
					let cachedLines: string[] | undefined;

					const editorTheme: EditorTheme = {
						borderColor: (s) => theme.fg("accent", s),
						selectList: {
							selectedPrefix: (t) => theme.fg("accent", t),
							selectedText: (t) => theme.fg("accent", t),
							description: (t) => theme.fg("muted", t),
							scrollInfo: (t) => theme.fg("dim", t),
							noMatch: (t) => theme.fg("warning", t),
						},
					};
					const editor = new Editor(tui, editorTheme);

					editor.onSubmit = (value) => {
						const trimmed = value.trim();
						if (trimmed) {
							done({ answer: trimmed, wasCustom: true });
						} else {
							editMode = false;
							editor.setText("");
							refresh();
						}
					};

					function refresh() {
						cachedLines = undefined;
						tui.requestRender();
					}

					function handleInput(data: string) {
						if (editMode) {
							if (matchesKey(data, Key.escape)) {
								editMode = false;
								editor.setText("");
								refresh();
								return;
							}
							editor.handleInput(data);
							refresh();
							return;
						}

						if (matchesKey(data, Key.up)) {
							optionIndex = Math.max(0, optionIndex - 1);
							refresh();
							return;
						}
						if (matchesKey(data, Key.down)) {
							optionIndex = Math.min(allOptions.length - 1, optionIndex + 1);
							refresh();
							return;
						}

						if (matchesKey(data, Key.enter)) {
							const selected = allOptions[optionIndex];
							if (selected.isOther) {
								editMode = true;
								refresh();
							} else {
								done({ answer: selected.label, wasCustom: false, index: optionIndex + 1 });
							}
							return;
						}

						if (matchesKey(data, Key.escape)) {
							done(null);
						}
					}

					function render(width: number): string[] {
						if (cachedLines) return cachedLines;

						const lines: string[] = [];
						const renderWidth = Math.max(1, width);
						const { addWrapped, addWrappedWithPrefix } = makeWrappers(renderWidth);

						lines.push(theme.fg("accent", "─".repeat(renderWidth)));
						addWrappedWithPrefix(lines, " ", theme.fg("text", params.question));
						lines.push("");

						for (let i = 0; i < allOptions.length; i++) {
							const opt = allOptions[i];
							const selected = i === optionIndex;
							const isOther = opt.isOther === true;
							const prefix = selected ? theme.fg("accent", "> ") : "  ";
							const label = `${i + 1}. ${opt.label}${isOther && editMode ? " ✎" : ""}`;
							const color = selected || (isOther && editMode) ? "accent" : "text";

							addWrappedWithPrefix(lines, prefix, theme.fg(color, label));

							// Show description if present
							if (opt.description) {
								addWrappedWithPrefix(lines, "     ", theme.fg("muted", opt.description));
							}
						}

						if (editMode) {
							lines.push("");
							addWrappedWithPrefix(lines, " ", theme.fg("muted", "Your answer:"));
							for (const line of editor.render(Math.max(1, renderWidth - 2))) {
								lines.push(` ${line}`);
							}
						}

						lines.push("");
						if (editMode) {
							addWrappedWithPrefix(lines, " ", theme.fg("dim", "Enter to submit • Esc to go back"));
						} else {
							addWrappedWithPrefix(lines, " ", theme.fg("dim", "↑↓ navigate • Enter to select • Esc to cancel"));
						}
						lines.push(theme.fg("accent", "─".repeat(renderWidth)));

						cachedLines = lines;
						return lines;
					}

					return {
						render,
						invalidate: () => {
							cachedLines = undefined;
						},
						handleInput,
					};
				},
				)
				.finally(() => ctx.ui.setWorkingVisible(true));
			}

			// Build simple options list for details
			const simpleOptions = params.options.map((o) => o.label);

			if (!result) {
				return {
					content: [{ type: "text", text: "User cancelled the selection" }],
					details: { question: params.question, options: simpleOptions, answer: null } as QuestionDetails,
				};
			}

			if (result.wasCustom) {
				return {
					content: [{ type: "text", text: `User wrote: ${result.answer}` }],
					details: {
						question: params.question,
						options: simpleOptions,
						answer: result.answer,
						wasCustom: true,
					} as QuestionDetails,
				};
			}
			return {
				content: [{ type: "text", text: `User selected: ${result.index}. ${result.answer}` }],
				details: {
					question: params.question,
					options: simpleOptions,
					answer: result.answer,
					wasCustom: false,
				} as QuestionDetails,
			};
		},

		renderCall(args, theme, _context) {
			let text = theme.fg("toolTitle", theme.bold("question ")) + theme.fg("muted", args.question);
			const opts = Array.isArray(args.options) ? args.options : [];
			if (opts.length) {
				const labels = opts.map((o: OptionWithDesc) => o.label);
				const numbered = [...labels, "Type something."].map((o, i) => `${i + 1}. ${o}`);
				text += `\n${theme.fg("dim", `  Options: ${numbered.join(", ")}`)}`;
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme, _context) {
			const details = result.details as QuestionDetails | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}

			if (details.answer === null) {
				return new Text(theme.fg("warning", "Cancelled"), 0, 0);
			}

			if (details.wasCustom) {
				return new Text(
					theme.fg("success", "✓ ") + theme.fg("muted", "(wrote) ") + theme.fg("accent", details.answer),
					0,
					0,
				);
			}
			const idx = details.options.indexOf(details.answer) + 1;
			const display = idx > 0 ? `${idx}. ${details.answer}` : details.answer;
			return new Text(theme.fg("success", "✓ ") + theme.fg("accent", display), 0, 0);
		},
	});

	// ----- questionnaire ----------------------------------------------------

	pi.registerTool({
		name: "questionnaire",
		label: "Questionnaire",
		description:
			"Ask the user one or more questions. Use for clarifying requirements, getting preferences, or confirming decisions. For single questions, shows a simple option list. For multiple questions, shows a tab-based interface.",
		parameters: QuestionnaireParams,
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const useRpc = canUseRpcUI(ctx);
			if (ctx.mode !== "tui" && !useRpc) {
				return questionnaireErrorResult("Error: UI not available (running in non-interactive mode)");
			}
			if (params.questions.length === 0) {
				return questionnaireErrorResult("Error: No questions provided");
			}

			// Normalize questions with defaults
			const questions: QuestionItem[] = params.questions.map((q, i) => ({
				...q,
				label: q.label || `Q${i + 1}`,
				allowOther: q.allowOther !== false,
			}));

			let result: QuestionnaireResult;
			if (useRpc) {
				const answers: Answer[] = [];
				let cancelled = false;
				for (let i = 0; i < questions.length; i++) {
					const q = questions[i];
					const header = params.questions[i].label?.trim();
					const title = header ? `[${header}] ${q.prompt}` : q.prompt;
					const picked = await promptRpcChoice(ctx, title, q.options, q.allowOther, signal);
					if (!picked) {
						cancelled = true;
						break;
					}
					if (picked.wasCustom) {
						answers.push({ id: q.id, value: picked.answer, label: picked.answer, wasCustom: true });
					} else {
						answers.push({
							id: q.id,
							value: picked.option.value,
							label: picked.option.label,
							wasCustom: false,
							index: picked.index,
						});
					}
				}
				result = { questions, answers, cancelled };
			} else {
				const isMulti = questions.length > 1;
				const totalTabs = questions.length + 1; // questions + Submit

				// See the question tool for why the working spinner is hidden while open.
				ctx.ui.setWorkingVisible(false);
				result = await ctx.ui
					.custom<QuestionnaireResult>((tui, theme, _kb, done) => {
				// State
				let currentTab = 0;
				let optionIndex = 0;
				let inputMode = false;
				let inputQuestionId: string | null = null;
				let cachedLines: string[] | undefined;
				const answers = new Map<string, Answer>();

				// Editor for "Type something" option
				const editorTheme: EditorTheme = {
					borderColor: (s) => theme.fg("accent", s),
					selectList: {
						selectedPrefix: (t) => theme.fg("accent", t),
						selectedText: (t) => theme.fg("accent", t),
						description: (t) => theme.fg("muted", t),
						scrollInfo: (t) => theme.fg("dim", t),
						noMatch: (t) => theme.fg("warning", t),
					},
				};
				const editor = new Editor(tui, editorTheme);

				// Helpers
				function refresh() {
					cachedLines = undefined;
					tui.requestRender();
				}

				function submit(cancelled: boolean) {
					done({ questions, answers: Array.from(answers.values()), cancelled });
				}

				function currentQuestion(): QuestionItem | undefined {
					return questions[currentTab];
				}

				function currentOptions(): RenderOption[] {
					const q = currentQuestion();
					if (!q) return [];
					const opts: RenderOption[] = [...q.options];
					if (q.allowOther) {
						opts.push({ value: "__other__", label: "Type something.", isOther: true });
					}
					return opts;
				}

				function allAnswered(): boolean {
					return questions.every((q) => answers.has(q.id));
				}

				function advanceAfterAnswer() {
					if (!isMulti) {
						submit(false);
						return;
					}
					if (currentTab < questions.length - 1) {
						currentTab++;
					} else {
						currentTab = questions.length; // Submit tab
					}
					optionIndex = 0;
					refresh();
				}

				function saveAnswer(questionId: string, value: string, label: string, wasCustom: boolean, index?: number) {
					answers.set(questionId, { id: questionId, value, label, wasCustom, index });
				}

				// Editor submit callback
				editor.onSubmit = (value) => {
					if (!inputQuestionId) return;
					const trimmed = value.trim() || "(no response)";
					saveAnswer(inputQuestionId, trimmed, trimmed, true);
					inputMode = false;
					inputQuestionId = null;
					editor.setText("");
					advanceAfterAnswer();
				};

				function handleInput(data: string) {
					// Input mode: route to editor
					if (inputMode) {
						if (matchesKey(data, Key.escape)) {
							inputMode = false;
							inputQuestionId = null;
							editor.setText("");
							refresh();
							return;
						}
						editor.handleInput(data);
						refresh();
						return;
					}

					const q = currentQuestion();
					const opts = currentOptions();

					// Tab navigation (multi-question only)
					if (isMulti) {
						if (matchesKey(data, Key.tab) || matchesKey(data, Key.right)) {
							currentTab = (currentTab + 1) % totalTabs;
							optionIndex = 0;
							refresh();
							return;
						}
						if (matchesKey(data, Key.shift("tab")) || matchesKey(data, Key.left)) {
							currentTab = (currentTab - 1 + totalTabs) % totalTabs;
							optionIndex = 0;
							refresh();
							return;
						}
					}

					// Submit tab
					if (currentTab === questions.length) {
						if (matchesKey(data, Key.enter) && allAnswered()) {
							submit(false);
						} else if (matchesKey(data, Key.escape)) {
							submit(true);
						}
						return;
					}

					// Option navigation
					if (matchesKey(data, Key.up)) {
						optionIndex = Math.max(0, optionIndex - 1);
						refresh();
						return;
					}
					if (matchesKey(data, Key.down)) {
						optionIndex = Math.min(opts.length - 1, optionIndex + 1);
						refresh();
						return;
					}

					// Select option
					if (matchesKey(data, Key.enter) && q) {
						const opt = opts[optionIndex];
						if (opt.isOther) {
							inputMode = true;
							inputQuestionId = q.id;
							editor.setText("");
							refresh();
							return;
						}
						saveAnswer(q.id, opt.value, opt.label, false, optionIndex + 1);
						advanceAfterAnswer();
						return;
					}

					// Cancel
					if (matchesKey(data, Key.escape)) {
						submit(true);
					}
				}

				function render(width: number): string[] {
					if (cachedLines) return cachedLines;

					const lines: string[] = [];
					const renderWidth = Math.max(1, width);
					const q = currentQuestion();
					const opts = currentOptions();
					const { addWrapped, addWrappedWithPrefix } = makeWrappers(renderWidth);

					lines.push(theme.fg("accent", "─".repeat(renderWidth)));

					// Tab bar (multi-question only)
					if (isMulti) {
						const tabs: string[] = ["← "];
						for (let i = 0; i < questions.length; i++) {
							const isActive = i === currentTab;
							const isAnswered = answers.has(questions[i].id);
							const lbl = questions[i].label;
							const box = isAnswered ? "■" : "□";
							const color = isAnswered ? "success" : "muted";
							const text = ` ${box} ${lbl} `;
							const styled = isActive ? theme.bg("selectedBg", theme.fg("text", text)) : theme.fg(color, text);
							tabs.push(`${styled} `);
						}
						const canSubmit = allAnswered();
						const isSubmitTab = currentTab === questions.length;
						const submitText = " ✓ Submit ";
						const submitStyled = isSubmitTab
							? theme.bg("selectedBg", theme.fg("text", submitText))
							: theme.fg(canSubmit ? "success" : "dim", submitText);
						tabs.push(`${submitStyled} →`);
						addWrappedWithPrefix(lines, " ", tabs.join(""));
						lines.push("");
					}

					// Helper to render options list
					function renderOptions() {
						for (let i = 0; i < opts.length; i++) {
							const opt = opts[i];
							const selected = i === optionIndex;
							const isOther = opt.isOther === true;
							const prefix = selected ? theme.fg("accent", "> ") : "  ";
							const label = `${i + 1}. ${opt.label}${isOther && inputMode ? " ✎" : ""}`;
							const color = selected || (isOther && inputMode) ? "accent" : "text";

							addWrappedWithPrefix(lines, prefix, theme.fg(color, label));
							if (opt.description) {
								addWrappedWithPrefix(lines, "     ", theme.fg("muted", opt.description));
							}
						}
					}

					// Content
					if (inputMode && q) {
						addWrappedWithPrefix(lines, " ", theme.fg("text", q.prompt));
						lines.push("");
						// Show options for reference
						renderOptions();
						lines.push("");
						addWrappedWithPrefix(lines, " ", theme.fg("muted", "Your answer:"));
						for (const line of editor.render(Math.max(1, renderWidth - 2))) {
							lines.push(` ${line}`);
						}
						lines.push("");
						addWrappedWithPrefix(lines, " ", theme.fg("dim", "Enter to submit • Esc to cancel"));
					} else if (currentTab === questions.length) {
						addWrappedWithPrefix(lines, " ", theme.fg("accent", theme.bold("Ready to submit")));
						lines.push("");
						for (const question of questions) {
							const answer = answers.get(question.id);
							if (answer) {
								const prefix = answer.wasCustom ? "(wrote) " : "";
								const summary = `${theme.fg("muted", `${question.label}: `)}${theme.fg("text", prefix + answer.label)}`;
								addWrappedWithPrefix(lines, " ", summary);
							}
						}
						lines.push("");
						if (allAnswered()) {
							addWrappedWithPrefix(lines, " ", theme.fg("success", "Press Enter to submit"));
						} else {
							const missing = questions
								.filter((q) => !answers.has(q.id))
								.map((q) => q.label)
								.join(", ");
							addWrappedWithPrefix(lines, " ", theme.fg("warning", `Unanswered: ${missing}`));
						}
					} else if (q) {
						addWrappedWithPrefix(lines, " ", theme.fg("text", q.prompt));
						lines.push("");
						renderOptions();
					}

					lines.push("");
					if (!inputMode) {
						const help = isMulti
							? "Tab/←→ navigate • ↑↓ select • Enter confirm • Esc cancel"
							: "↑↓ navigate • Enter select • Esc cancel";
						addWrappedWithPrefix(lines, " ", theme.fg("dim", help));
					}
					lines.push(theme.fg("accent", "─".repeat(renderWidth)));

					cachedLines = lines;
					return lines;
				}

				return {
					render,
					invalidate: () => {
						cachedLines = undefined;
					},
					handleInput,
				};
				})
				.finally(() => ctx.ui.setWorkingVisible(true));
			}

			if (result.cancelled) {
				return {
					content: [{ type: "text", text: "User cancelled the questionnaire" }],
					details: result,
				};
			}

			const answerLines = result.answers.map((a) => {
				const qLabel = questions.find((q) => q.id === a.id)?.label || a.id;
				if (a.wasCustom) {
					return `${qLabel}: user wrote: ${a.label}`;
				}
				return `${qLabel}: user selected: ${a.index}. ${a.label}`;
			});

			return {
				content: [{ type: "text", text: answerLines.join("\n") }],
				details: result,
			};
		},

		renderCall(args, theme, _context) {
			const qs = (args.questions as QuestionItem[]) || [];
			const count = qs.length;
			const labels = qs.map((q) => q.label || q.id).join(", ");
			let text = theme.fg("toolTitle", theme.bold("questionnaire "));
			text += theme.fg("muted", `${count} question${count !== 1 ? "s" : ""}`);
			if (labels) {
				text += theme.fg("dim", ` (${labels})`);
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, _options, theme, _context) {
			const details = result.details as QuestionnaireResult | undefined;
			if (!details) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "", 0, 0);
			}
			if (details.cancelled) {
				return new Text(theme.fg("warning", "Cancelled"), 0, 0);
			}
			const lines = details.answers.map((a) => {
				if (a.wasCustom) {
					return `${theme.fg("success", "✓ ")}${theme.fg("accent", a.id)}: ${theme.fg("muted", "(wrote) ")}${a.label}`;
				}
				const display = a.index ? `${a.index}. ${a.label}` : a.label;
				return `${theme.fg("success", "✓ ")}${theme.fg("accent", a.id)}: ${display}`;
			});
			return new Text(lines.join("\n"), 0, 0);
		},
	});
}

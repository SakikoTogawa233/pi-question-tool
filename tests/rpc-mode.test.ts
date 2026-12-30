/**
 * Tests for RPC-mode fallback: when ctx.mode === "rpc" && ctx.hasUI, both
 * tools use ctx.ui.select() and ctx.ui.input() instead of ctx.ui.custom().
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import registerExtension from "../extensions/index.ts";

type ToolResult = {
	content: { type: string; text: string }[];
	details: Record<string, unknown>;
};

type ToolDef = {
	name: string;
	executionMode?: string;
	execute: (
		toolCallId: string,
		params: unknown,
		signal: AbortSignal | undefined,
		onUpdate: unknown,
		ctx: unknown,
	) => Promise<ToolResult>;
};

type RpcCall =
	| { kind: "select"; title: string; options: string[]; opts: { signal?: AbortSignal } | undefined }
	| { kind: "input"; title: string; placeholder: string | undefined; opts: { signal?: AbortSignal } | undefined };

function registerTools(): Map<string, ToolDef> {
	const tools = new Map<string, ToolDef>();
	registerExtension({ registerTool: (def: ToolDef) => tools.set(def.name, def) } as never);
	return tools;
}

const tools = registerTools();
const question = tools.get("question")!;
const questionnaire = tools.get("questionnaire")!;

function makeRpcCtx(
	selectAnswers: Array<string | undefined>,
	inputAnswers: Array<string | undefined> = [],
	options: { mode?: "rpc" | "print"; hasUI?: boolean } = {},
) {
	const calls: RpcCall[] = [];
	const forbidden: string[] = [];
	let si = 0;
	let ii = 0;
	const ctx = {
		mode: options.mode ?? "rpc",
		hasUI: options.hasUI ?? true,
		ui: {
			select: async (title: string, choices: string[], opts?: { signal?: AbortSignal }) => {
				calls.push({ kind: "select", title, options: choices, opts });
				return selectAnswers[si++];
			},
			input: async (title: string, placeholder?: string, opts?: { signal?: AbortSignal }) => {
				calls.push({ kind: "input", title, placeholder, opts });
				return inputAnswers[ii++];
			},
			custom: () => {
				forbidden.push("custom");
				throw new Error("custom() must not be called in RPC mode");
			},
			setWorkingVisible: () => {
				forbidden.push("setWorkingVisible");
			},
		},
	};
	return { ctx, calls, forbidden };
}

const QUESTION_PARAMS = {
	question: "Pick one?",
	options: [
		{ label: "Alpha", description: "first option" },
		{ label: "Beta" },
	],
};

// ---------------------------------------------------------------------------
// question
// ---------------------------------------------------------------------------

test("question (rpc): selecting an option returns exact TUI result shape", async () => {
	const ac = new AbortController();
	const { ctx, calls, forbidden } = makeRpcCtx(["1. Alpha - first option"]);
	const result = await question.execute("t1", QUESTION_PARAMS, ac.signal, undefined, ctx);

	assert.deepEqual(forbidden, []);
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0], {
		kind: "select",
		title: "Pick one?",
		options: ["1. Alpha - first option", "2. Beta", "Type something."],
		opts: { signal: ac.signal },
	});
	assert.deepEqual(result, {
		content: [{ type: "text", text: "User selected: 1. Alpha" }],
		details: {
			question: "Pick one?",
			options: ["Alpha", "Beta"],
			answer: "Alpha",
			wasCustom: false,
		},
	});
});

test("question (rpc): 'Type something.' prompts input with empty placeholder", async () => {
	const ac = new AbortController();
	const { ctx, calls, forbidden } = makeRpcCtx(["Type something."], ["  custom choice  "]);
	const result = await question.execute("t1", QUESTION_PARAMS, ac.signal, undefined, ctx);

	assert.deepEqual(forbidden, []);
	assert.equal(calls.length, 2);
	assert.deepEqual(calls[1], {
		kind: "input",
		title: "Pick one?",
		placeholder: "",
		opts: { signal: ac.signal },
	});
	assert.deepEqual(result, {
		content: [{ type: "text", text: "User wrote: custom choice" }],
		details: {
			question: "Pick one?",
			options: ["Alpha", "Beta"],
			answer: "custom choice",
			wasCustom: true,
		},
	});
});

test("question (rpc): accepts bare option labels with or without descriptions", async () => {
	const plainParams = {
		question: "Which color?",
		options: [{ label: "Alpha" }, { label: "Beta" }],
	};
	const rPlain = await question.execute("t1", plainParams, undefined, undefined, makeRpcCtx(["Alpha"]).ctx);
	assert.deepEqual(rPlain, {
		content: [{ type: "text", text: "User selected: 1. Alpha" }],
		details: {
			question: "Which color?",
			options: ["Alpha", "Beta"],
			answer: "Alpha",
			wasCustom: false,
		},
	});

	const rDesc = await question.execute("t2", QUESTION_PARAMS, undefined, undefined, makeRpcCtx(["Alpha"]).ctx);
	assert.deepEqual(rDesc, {
		content: [{ type: "text", text: "User selected: 1. Alpha" }],
		details: {
			question: "Pick one?",
			options: ["Alpha", "Beta"],
			answer: "Alpha",
			wasCustom: false,
		},
	});

	const rTrimmed = await question.execute("t3", QUESTION_PARAMS, undefined, undefined, makeRpcCtx(["  Beta  "]).ctx);
	assert.deepEqual(rTrimmed, {
		content: [{ type: "text", text: "User selected: 2. Beta" }],
		details: {
			question: "Pick one?",
			options: ["Alpha", "Beta"],
			answer: "Beta",
			wasCustom: false,
		},
	});
});

test("question (rpc): direct custom text from select returns custom answer", async () => {
	const { ctx, calls } = makeRpcCtx(["  Purple  "]);
	const result = await question.execute("t1", QUESTION_PARAMS, undefined, undefined, ctx);

	assert.equal(calls.length, 1);
	assert.deepEqual(result, {
		content: [{ type: "text", text: "User wrote: Purple" }],
		details: {
			question: "Pick one?",
			options: ["Alpha", "Beta"],
			answer: "Purple",
			wasCustom: true,
		},
	});
});

test("question (rpc): cancelling or blank select response returns cancelled result shape", async () => {
	for (const selectVal of [undefined, "", "   "]) {
		const { ctx, calls } = makeRpcCtx([selectVal]);
		const result = await question.execute("t1", QUESTION_PARAMS, undefined, undefined, ctx);

		assert.equal(calls.length, 1);
		assert.deepEqual(result, {
			content: [{ type: "text", text: "User cancelled the selection" }],
			details: {
				question: "Pick one?",
				options: ["Alpha", "Beta"],
				answer: null,
			},
		});
	}
});

test("question (rpc): ambiguous duplicate option label cancels while formatted choice selects", async () => {
	const params = {
		question: "Which Alpha?",
		options: [
			{ label: "Alpha", description: "first" },
			{ label: "Alpha", description: "second" },
		],
	};
	const cancelled = await question.execute("t1", params, undefined, undefined, makeRpcCtx(["Alpha"]).ctx);
	assert.deepEqual(cancelled, {
		content: [{ type: "text", text: "User cancelled the selection" }],
		details: {
			question: "Which Alpha?",
			options: ["Alpha", "Alpha"],
			answer: null,
		},
	});

	const selected = await question.execute("t2", params, undefined, undefined, makeRpcCtx(["2. Alpha - second"]).ctx);
	assert.deepEqual(selected, {
		content: [{ type: "text", text: "User selected: 2. Alpha" }],
		details: {
			question: "Which Alpha?",
			options: ["Alpha", "Alpha"],
			answer: "Alpha",
			wasCustom: false,
		},
	});
});

test("question (rpc): cancelling or blank custom input returns cancelled result shape", async () => {
	for (const inputVal of [undefined, "   "]) {
		const { ctx, calls } = makeRpcCtx(["Type something."], [inputVal]);
		const result = await question.execute("t1", QUESTION_PARAMS, undefined, undefined, ctx);

		assert.equal(calls.length, 2);
		assert.deepEqual(result, {
			content: [{ type: "text", text: "User cancelled the selection" }],
			details: {
				question: "Pick one?",
				options: ["Alpha", "Beta"],
				answer: null,
			},
		});
	}
});

test("question (rpc): avoids displayed-choice collisions with bare labels or values", async () => {
	const params = {
		question: "Which option?",
		options: [{ label: "Alpha" }, { label: "1. Alpha" }],
	};

	const c0 = makeRpcCtx(["[1] Alpha"]);
	const r0 = await question.execute("t1", params, undefined, undefined, c0.ctx);
	assert.equal(c0.calls[0].kind, "select");
	assert.deepEqual(c0.calls[0].options, ["[1] Alpha", "[2] 1. Alpha", "Type something."]);
	assert.deepEqual(r0, {
		content: [{ type: "text", text: "User selected: 1. Alpha" }],
		details: {
			question: "Which option?",
			options: ["Alpha", "1. Alpha"],
			answer: "Alpha",
			wasCustom: false,
		},
	});

	const rBareSecond = await question.execute("t2", params, undefined, undefined, makeRpcCtx(["1. Alpha"]).ctx);
	assert.deepEqual(rBareSecond, {
		content: [{ type: "text", text: "User selected: 2. 1. Alpha" }],
		details: {
			question: "Which option?",
			options: ["Alpha", "1. Alpha"],
			answer: "1. Alpha",
			wasCustom: false,
		},
	});

	const rBareFirst = await question.execute("t3", params, undefined, undefined, makeRpcCtx(["Alpha"]).ctx);
	assert.deepEqual(rBareFirst, {
		content: [{ type: "text", text: "User selected: 1. Alpha" }],
		details: {
			question: "Which option?",
			options: ["Alpha", "1. Alpha"],
			answer: "Alpha",
			wasCustom: false,
		},
	});

	const rDisplaySecond = await question.execute("t4", params, undefined, undefined, makeRpcCtx(["[2] 1. Alpha"]).ctx);
	assert.deepEqual(rDisplaySecond, {
		content: [{ type: "text", text: "User selected: 2. 1. Alpha" }],
		details: {
			question: "Which option?",
			options: ["Alpha", "1. Alpha"],
			answer: "1. Alpha",
			wasCustom: false,
		},
	});

	const triple = {
		question: "Triple?",
		options: [{ label: "Alpha" }, { label: "1. Alpha" }, { label: "[1] Alpha" }],
	};
	const cTriple = makeRpcCtx(["#1: Alpha"]);
	const rTriple = await question.execute("t5", triple, undefined, undefined, cTriple.ctx);
	assert.equal(cTriple.calls[0].kind, "select");
	assert.deepEqual(cTriple.calls[0].options, ["#1: Alpha", "#2: 1. Alpha", "#3: [1] Alpha", "Type something."]);
	assert.equal(rTriple.details.answer, "Alpha");
	assert.equal(rTriple.details.wasCustom, false);
});

test("question (rpc): preserves leading and trailing spaces in option labels", async () => {
	const params = {
		question: "Whitespace?",
		options: [{ label: "Alpha " }, { label: " Beta" }],
	};
	const r1 = await question.execute("t1", params, undefined, undefined, makeRpcCtx(["Alpha "]).ctx);
	assert.deepEqual(r1, {
		content: [{ type: "text", text: "User selected: 1. Alpha " }],
		details: {
			question: "Whitespace?",
			options: ["Alpha ", " Beta"],
			answer: "Alpha ",
			wasCustom: false,
		},
	});

	const r2 = await question.execute("t2", params, undefined, undefined, makeRpcCtx([" Beta"]).ctx);
	assert.deepEqual(r2, {
		content: [{ type: "text", text: "User selected: 2.  Beta" }],
		details: {
			question: "Whitespace?",
			options: ["Alpha ", " Beta"],
			answer: " Beta",
			wasCustom: false,
		},
	});

	const dup = {
		question: "Exact vs spaced?",
		options: [{ label: "Alpha" }, { label: "Alpha " }],
	};
	const rExact = await question.execute("t3", dup, undefined, undefined, makeRpcCtx(["Alpha"]).ctx);
	assert.equal(rExact.details.answer, "Alpha");
	assert.equal(rExact.details.wasCustom, false);
	const rSpaced = await question.execute("t4", dup, undefined, undefined, makeRpcCtx(["Alpha "]).ctx);
	assert.equal(rSpaced.details.answer, "Alpha ");
	assert.equal(rSpaced.details.wasCustom, false);
	const rAmbig = await question.execute("t5", dup, undefined, undefined, makeRpcCtx(["  Alpha  "]).ctx);
	assert.equal(rAmbig.details.answer, null);
});

test("question (rpc): option named 'Type something.' uses non-colliding custom sentinel", async () => {
	const params = {
		question: "Literal?",
		options: [{ label: "Type something." }, { label: "Other" }],
	};
	const fmt = makeRpcCtx(["1. Type something."]);
	const rFmt = await question.execute("t1", params, undefined, undefined, fmt.ctx);
	assert.equal(fmt.calls.length, 1);
	assert.equal(fmt.calls[0].kind, "select");
	assert.deepEqual(fmt.calls[0].options, ["1. Type something.", "2. Other", "Type something. (custom)"]);
	assert.deepEqual(rFmt, {
		content: [{ type: "text", text: "User selected: 1. Type something." }],
		details: {
			question: "Literal?",
			options: ["Type something.", "Other"],
			answer: "Type something.",
			wasCustom: false,
		},
	});

	const bare = makeRpcCtx(["Type something."]);
	const rBare = await question.execute("t2", params, undefined, undefined, bare.ctx);
	assert.equal(bare.calls.length, 1);
	assert.equal(rBare.content[0].text, "User selected: 1. Type something.");
	assert.equal(rBare.details.wasCustom, false);

	const custom = makeRpcCtx(["Type something. (custom)"], ["typed answer"]);
	const rCustom = await question.execute("t3", params, undefined, undefined, custom.ctx);
	assert.equal(custom.calls.length, 2);
	assert.equal(rCustom.content[0].text, "User wrote: typed answer");
	assert.equal(rCustom.details.wasCustom, true);

	const nested = {
		question: "Nested?",
		options: [{ label: "Type something." }, { label: "Type something. (custom)" }],
	};
	const nestedCtx = makeRpcCtx(["Type something. (custom 2)"], ["deep"]);
	const rNested = await question.execute("t4", nested, undefined, undefined, nestedCtx.ctx);
	assert.equal(nestedCtx.calls[0].kind, "select");
	assert.deepEqual(nestedCtx.calls[0].options, [
		"1. Type something.",
		"2. Type something. (custom)",
		"Type something. (custom 2)",
	]);
	assert.equal(rNested.content[0].text, "User wrote: deep");
	assert.equal(rNested.details.wasCustom, true);
});

test("question (rpc): empty options returns error without prompting", async () => {
	const { ctx, calls } = makeRpcCtx([]);
	const result = await question.execute("t1", { question: "?", options: [] }, undefined, undefined, ctx);

	assert.deepEqual(calls, []);
	assert.deepEqual(result, {
		content: [{ type: "text", text: "Error: No options provided" }],
		details: { question: "?", options: [], answer: null },
	});
});

// ---------------------------------------------------------------------------
// questionnaire
// ---------------------------------------------------------------------------

test("questionnaire (rpc): sequential prompts honor label, allowOther: false, and custom input", async () => {
	const ac = new AbortController();
	const params = {
		questions: [
			{
				id: "scope",
				label: "Scope",
				prompt: "Which area?",
				options: [
					{ value: "api", label: "API", description: "backend routes" },
					{ value: "ui", label: "UI" },
				],
				allowOther: false,
			},
			{
				id: "notes",
				prompt: "Any extra notes?",
				options: [{ value: "none", label: "None" }],
			},
		],
	};
	const { ctx, calls, forbidden } = makeRpcCtx(["1. API - backend routes", "Type something."], ["  check logs  "]);
	const result = await questionnaire.execute("t1", params, ac.signal, undefined, ctx);

	assert.deepEqual(forbidden, []);
	assert.deepEqual(calls, [
		{
			kind: "select",
			title: "[Scope] Which area?",
			options: ["1. API - backend routes", "2. UI"],
			opts: { signal: ac.signal },
		},
		{
			kind: "select",
			title: "Any extra notes?",
			options: ["1. None", "Type something."],
			opts: { signal: ac.signal },
		},
		{
			kind: "input",
			title: "Any extra notes?",
			placeholder: "",
			opts: { signal: ac.signal },
		},
	]);
	assert.deepEqual(result, {
		content: [
			{
				type: "text",
				text: "Scope: user selected: 1. API\nQ2: user wrote: check logs",
			},
		],
		details: {
			questions: [
				{
					id: "scope",
					label: "Scope",
					prompt: "Which area?",
					options: [
						{ value: "api", label: "API", description: "backend routes" },
						{ value: "ui", label: "UI" },
					],
					allowOther: false,
				},
				{
					id: "notes",
					label: "Q2",
					prompt: "Any extra notes?",
					options: [{ value: "none", label: "None" }],
					allowOther: true,
				},
			],
			answers: [
				{ id: "scope", value: "api", label: "API", wasCustom: false, index: 1 },
				{ id: "notes", value: "check logs", label: "check logs", wasCustom: true },
			],
			cancelled: false,
		},
	});
});

test("questionnaire (rpc): accepts bare label, option value, and direct custom text", async () => {
	const params = {
		questions: [
			{
				id: "scope",
				label: "Scope",
				prompt: "Which area?",
				options: [
					{ value: "api", label: "API", description: "backend routes" },
					{ value: "ui", label: "UI" },
				],
				allowOther: false,
			},
			{
				id: "env",
				prompt: "Which env?",
				options: [
					{ value: "prod", label: "Production" },
					{ value: "stage", label: "Staging" },
				],
			},
			{
				id: "notes",
				prompt: "Notes?",
				options: [{ value: "none", label: "None" }],
			},
		],
	};
	const { ctx, calls } = makeRpcCtx(["API", "stage", "  check logs  "]);
	const result = await questionnaire.execute("t1", params, undefined, undefined, ctx);

	assert.equal(calls.length, 3);
	assert.deepEqual(result.content, [
		{
			type: "text",
			text: "Scope: user selected: 1. API\nQ2: user selected: 2. Staging\nQ3: user wrote: check logs",
		},
	]);
	assert.deepEqual(result.details.answers, [
		{ id: "scope", value: "api", label: "API", wasCustom: false, index: 1 },
		{ id: "env", value: "stage", label: "Staging", wasCustom: false, index: 2 },
		{ id: "notes", value: "check logs", label: "check logs", wasCustom: true },
	]);
	assert.equal(result.details.cancelled, false);
});

test("questionnaire (rpc): rejects unmatched text when allowOther is false and ambiguous label/value", async () => {
	const noOther = {
		questions: [
			{
				id: "q1",
				prompt: "Pick?",
				options: [{ value: "a", label: "Alpha" }],
				allowOther: false,
			},
		],
	};
	const r1 = await questionnaire.execute("t1", noOther, undefined, undefined, makeRpcCtx(["Purple"]).ctx);
	assert.equal(r1.details.cancelled, true);

	const ambiguous = {
		questions: [
			{
				id: "q1",
				prompt: "Cross?",
				options: [
					{ value: "b", label: "a" },
					{ value: "a", label: "b" },
				],
			},
		],
	};
	const r2 = await questionnaire.execute("t2", ambiguous, undefined, undefined, makeRpcCtx(["a"]).ctx);
	assert.equal(r2.details.cancelled, true);
});

test("questionnaire (rpc): preserves trailing spaces in option values and avoids sentinel collision", async () => {
	const params = {
		questions: [
			{
				id: "svc",
				prompt: "Which service?",
				options: [
					{ value: "api ", label: "API" },
					{ value: "ui", label: "UI" },
				],
				allowOther: false,
			},
			{
				id: "lit",
				prompt: "Which action?",
				options: [
					{ value: "Type something.", label: "Literal" },
					{ value: "other", label: "Other" },
				],
			},
		],
	};
	const { ctx, calls } = makeRpcCtx(["api ", "Type something."]);
	const result = await questionnaire.execute("t1", params, undefined, undefined, ctx);

	assert.equal(calls.length, 2);
	assert.equal(calls[1].kind, "select");
	assert.deepEqual(calls[1].options, ["1. Literal", "2. Other", "Type something. (custom)"]);
	assert.equal(result.details.cancelled, false);
	assert.deepEqual(result.details.answers, [
		{ id: "svc", value: "api ", label: "API", wasCustom: false, index: 1 },
		{ id: "lit", value: "Type something.", label: "Literal", wasCustom: false, index: 1 },
	]);
	const valueCollision = {
		questions: [
			{
				id: "vc",
				prompt: "Value collision?",
				options: [
					{ value: "first", label: "Alpha" },
					{ value: "1. Alpha", label: "Beta" },
				],
			},
		],
	};
	const vcCtx = makeRpcCtx(["[1] Alpha"]);
	const vcRes = await questionnaire.execute("t2", valueCollision, undefined, undefined, vcCtx.ctx);
	assert.equal(vcCtx.calls[0].kind, "select");
	assert.deepEqual(vcCtx.calls[0].options, ["[1] Alpha", "[2] Beta", "Type something."]);
	assert.deepEqual(vcRes.details.answers, [
		{ id: "vc", value: "first", label: "Alpha", wasCustom: false, index: 1 },
	]);
});

test("both question and questionnaire declare sequential executionMode", () => {
	assert.equal(question.executionMode, "sequential");
	assert.equal(questionnaire.executionMode, "sequential");
});

test("questionnaire (rpc): cancelling mid-questionnaire returns cancelled result shape", async () => {
	const params = {
		questions: [
			{ id: "q1", label: "First", prompt: "Q1?", options: [{ value: "a", label: "A" }] },
			{ id: "q2", label: "Second", prompt: "Q2?", options: [{ value: "b", label: "B" }] },
		],
	};
	const { ctx, calls } = makeRpcCtx(["1. A", undefined]);
	const result = await questionnaire.execute("t1", params, undefined, undefined, ctx);

	assert.equal(calls.length, 2);
	assert.deepEqual(result, {
		content: [{ type: "text", text: "User cancelled the questionnaire" }],
		details: {
			questions: [
				{ id: "q1", label: "First", prompt: "Q1?", options: [{ value: "a", label: "A" }], allowOther: true },
				{ id: "q2", label: "Second", prompt: "Q2?", options: [{ value: "b", label: "B" }], allowOther: true },
			],
			answers: [{ id: "q1", value: "a", label: "A", wasCustom: false, index: 1 }],
			cancelled: true,
		},
	});
});

// ---------------------------------------------------------------------------
// non-interactive error paths
// ---------------------------------------------------------------------------

test("non-interactive modes return UI not available error for both tools", async () => {
	const qParams = {
		questions: [{ id: "q1", prompt: "Pick?", options: [{ value: "a", label: "A" }] }],
	};
	for (const cfg of [
		{ mode: "print" as const, hasUI: false },
		{ mode: "print" as const, hasUI: true },
		{ mode: "rpc" as const, hasUI: false },
	]) {
		const { ctx, calls, forbidden } = makeRpcCtx([], [], cfg);
		const r1 = await question.execute("t1", QUESTION_PARAMS, undefined, undefined, ctx);
		const r2 = await questionnaire.execute("t2", qParams, undefined, undefined, ctx);

		assert.deepEqual(calls, []);
		assert.deepEqual(forbidden, []);
		assert.match(r1.content[0].text, /^Error: UI not available/);
		assert.match(r2.content[0].text, /^Error: UI not available/);
	}
});

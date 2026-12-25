import assert from "node:assert/strict"
import { test } from "node:test"
import { dominantResidualBucket, fitContext, type FitContextInput } from "../src/budget.js"
import type { RequestMessage, ToolCallInfo } from "../src/types.js"

function session(messages: RequestMessage[]): {
  messages: RequestMessage[]
  toolCalls: Map<string, ToolCallInfo>
  ledger: Map<string, { kind: "truncated"; text: string }>
} {
  const toolCalls = new Map<string, ToolCallInfo>()
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message) continue
    for (const part of Array.isArray(message.content) ? message.content : []) {
      const call = part as { type?: string; id?: string; name?: string; input?: unknown }
      if (call.type !== "tool-call" || typeof call.id !== "string") continue
      toolCalls.set(call.id, { id: call.id, name: call.name ?? "shell", input: call.input })
    }
  }
  const ledger = new Map<string, { kind: "truncated"; text: string }>()
  for (const id of toolCalls.keys()) ledger.set(id, { kind: "truncated", text: "tool result truncated to fit" })
  return { messages, toolCalls, ledger }
}

function longHistory(count: number): RequestMessage[] {
  const messages: RequestMessage[] = [
    { role: "user", content: [{ type: "text", text: "Implement the long feature and keep the logs useful." }] },
  ]
  for (let index = 0; index < count; index += 1) {
    const id = `call_${index}`
    const body = `file-${index}.ts ${"let value = compute(segment);\n".repeat(28)}`
    messages.push({
      role: "assistant",
      content: [{
        type: "tool-call",
        id,
        name: "write",
        input: { filePath: `/repo/src/file-${index}.ts`, content: body },
      }],
    })
    messages.push({
      role: "tool",
      content: [{
        type: "tool-result",
        id,
        name: "write",
        result: { type: "text", value: `wrote file-${index}.ts` },
      }],
    })
  }
  messages.push({ role: "user", content: [{ type: "text", text: "Now verify the result." }] })
  return messages
}

function inputFor(messages: RequestMessage[], overrides: Partial<FitContextInput> = {}): FitContextInput {
  const { toolCalls, ledger } = session(messages)
  return {
    messages,
    availableTokens: 3_000,
    keepRecentMessages: 2,
    keepRecentTokens: 0,
    minToolResultTokens: 200,
    placeholderTokens: 64,
    truncateHeadroomRatio: 0.2,
    truncateHeadroomTokens: 40_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    trimReasoning: "last-resort",
    maxToolInputTokens: 128,
    stubOldToolInputs: true,
    toolCalls,
    ledger,
    ...overrides,
  }
}

test("stubOldToolInputs stubs every eligible old tool-call input in one pass and fits", () => {
  const messages = longHistory(40)
  const result = fitContext(inputFor(messages))
  assert.ok(result.inputsStubbed >= 35)
  assert.ok(result.afterTokens <= 3_000)
  assert.equal(result.overBudget, false)
  assert.ok(result.inputsTrimmed <= result.inputsStubbed)
  // Every earlier tool-call part still exists with a valid id and compact input.
  const calls = messages.flatMap((message) => Array.isArray(message.content) ? message.content : [])
    .filter((part) => (part as { type?: string }).type === "tool-call") as Array<{ id: string; input: Record<string, unknown> }>
  assert.equal(calls.length, 40)
  assert.ok(calls.every((call) => typeof call.id === "string"))
  const stubbed = calls.filter((call) => call.input?.filePath === "[omitted]")
  assert.ok(stubbed.length >= 35)
})

test("stubOldToolInputs defaults off and leaves old inputs as capped by maxToolInputTokens", () => {
  const messages = longHistory(40)
  const disabled = fitContext(inputFor(messages, { stubOldToolInputs: false }))
  assert.equal(disabled.inputsStubbed, 0)
  const smallCap = fitContext(inputFor(longHistory(40), { stubOldToolInputs: undefined }))
  assert.equal(smallCap.inputsStubbed, 0)
  const tiny = fitContext(inputFor(longHistory(40), { maxToolInputTokens: 8 }))
  assert.ok(tiny.inputsStubbed > 0)
})

test("stubOldToolInputs leaves shell and read arguments intact", () => {
  const messages: RequestMessage[] = [
    { role: "user", content: [{ type: "text", text: "task" }] },
    {
      role: "assistant",
      content: [
        { type: "tool-call", id: "shell-long", name: "shell", input: { command: "sed -n '1,400p' " + "x".repeat(600), workdir: "/repo" } },
        { type: "tool-call", id: "read-long", name: "read", input: { filePath: "/repo/src/" + "y".repeat(600) + ".ts" } },
        { type: "tool-call", id: "write-long", name: "write", input: { filePath: "/repo/src/out.ts", content: "z".repeat(600) } },
      ],
    },
    { role: "tool", content: [{ type: "tool-result", id: "shell-long", name: "shell", result: { type: "text", value: "ok" } }] },
    { role: "tool", content: [{ type: "tool-result", id: "read-long", name: "read", result: { type: "text", value: "ok" } }] },
    { role: "tool", content: [{ type: "tool-result", id: "write-long", name: "write", result: { type: "text", value: "ok" } }] },
    { role: "user", content: [{ type: "text", text: "latest" }] },
  ]
  const result = fitContext(inputFor(messages, {
    availableTokens: 200,
    keepRecentMessages: 1,
    maxToolInputTokens: 128,
    stubOldToolInputs: true,
  }))
  const parts = messages[1]?.content as Array<{ id: string; input: Record<string, unknown> }>
  assert.ok(String(parts.find((part) => part.id === "shell-long")?.input?.command).includes("sed -n"))
  assert.ok(String(parts.find((part) => part.id === "read-long")?.input?.filePath).includes("/repo/src/"))
  assert.equal(parts.find((part) => part.id === "write-long")?.input?.content, "[omitted]")
  assert.ok(result.inputsStubbed >= 1)
})

test("stubOldToolInputs skips protected tail, uncommitted calls, protected calls, and tiny inputs", () => {
  const messages: RequestMessage[] = [
    { role: "user", content: [{ type: "text", text: "task" }] },
    {
      role: "assistant",
      content: [
        { type: "tool-call", id: "old-committed", name: "write", input: { content: "x".repeat(600) } },
        { type: "tool-call", id: "old-uncommitted", name: "write", input: { content: "y".repeat(600) } },
        { type: "tool-call", id: "old-protected", name: "write", input: { content: "z".repeat(600) } },
        { type: "tool-call", id: "old-tiny", name: "shell", input: { command: "ls" } },
        { type: "tool-call", id: "recent", name: "write", input: { content: "r".repeat(600) } },
      ],
    },
    { role: "tool", content: [{ type: "tool-result", id: "old-committed", name: "write", result: { type: "text", value: "ok" } }] },
    { role: "user", content: [{ type: "text", text: "latest" }] },
  ]
  const toolCalls = new Map<string, ToolCallInfo>()
  for (const id of ["old-committed", "old-uncommitted", "old-protected", "old-tiny", "recent"]) {
    toolCalls.set(id, { id, name: id === "old-tiny" ? "shell" : "write", input: {} })
  }
  const protectedCall = { type: "tool-call" as const, id: "old-protected", name: "skill", input: { content: "z".repeat(600) } }
  ;(messages[1]?.content as unknown[])[2] = protectedCall
  const result = fitContext({
    messages,
    availableTokens: 700,
    keepRecentMessages: 1,
    keepRecentTokens: 0,
    minToolResultTokens: 200,
    placeholderTokens: 64,
    truncateHeadroomRatio: 0.2,
    truncateHeadroomTokens: 40_000,
    charsPerToken: 4,
    truncateToolResults: true,
    deduplicate: true,
    trimReasoning: "last-resort",
    maxToolInputTokens: 128,
    stubOldToolInputs: true,
    toolCalls,
    ledger: new Map([
      ["old-committed", { kind: "truncated" as const, text: "stub" }],
      ["old-protected", { kind: "truncated" as const, text: "stub" }],
    ]),
    protection: { tools: ["skill"], files: [] },
  })
  const parts = messages[1]?.content as Array<{ id: string; input: Record<string, unknown> }>
  assert.equal(parts.find((part) => part.id === "old-committed")?.input?.content, "[omitted]")
  assert.ok(String(parts.find((part) => part.id === "old-uncommitted")?.input?.content).length >= 128)
  assert.ok(String(parts.find((part) => part.id === "old-protected")?.input?.content).length >= 128)
  assert.equal(parts.find((part) => part.id === "old-tiny")?.input?.command, "ls")
  assert.ok(String(parts.find((part) => part.id === "recent")?.input?.content).length >= 128)
  assert.ok(result.inputsStubbed >= 1)
})

test("capped tool-call inputs are persisted in the ledger and stay capped on later requests", () => {
  const build = () => [
    { role: "assistant" as const, content: [{ type: "tool-call", id: "call_1", name: "shell", input: { command: `echo ${"x".repeat(4_000)}` } }] },
    { role: "tool" as const, content: [{ type: "tool-result", id: "call_1", name: "shell", result: { type: "text", value: "ok" } }] },
    { role: "user" as const, content: [{ type: "text", text: "now" }] },
  ]
  const first = session(build())
  const input1 = inputFor(first.messages, {
    availableTokens: 40,
    keepRecentMessages: 1,
    stubOldToolInputs: false,
    maxToolInputTokens: 16,
    ledger: first.ledger,
  })
  const run1 = fitContext(input1)
  assert.equal(run1.inputsTrimmed, 1)
  assert.equal(first.ledger.get("input:call_1")?.kind, "input")

  // Next request starts from the host's raw input again with the same ledger.
  const second = build()
  const run2 = fitContext(inputFor(second, {
    availableTokens: 1_000_000,
    keepRecentMessages: 1,
    stubOldToolInputs: false,
    maxToolInputTokens: 16,
    ledger: first.ledger,
  }))
  assert.equal(run2.inputsTrimmed, 0)
  const capped = (second[0]!.content as { input: { command: string } }[])[0]!.input.command
  assert.ok(capped.length <= 69)
  assert.equal(run2.afterTokens, run1.afterTokens)

  // A tight follow-up request does not count the committed cap as a new trim
  // and does not flip the input back to raw.
  const third = build()
  const run3 = fitContext(inputFor(third, {
    availableTokens: 40,
    keepRecentMessages: 1,
    stubOldToolInputs: false,
    maxToolInputTokens: 16,
    ledger: first.ledger,
  }))
  assert.equal(run3.inputsTrimmed, 0)
  assert.equal(run3.afterTokens, run1.afterTokens)
  assert.ok((third[0]!.content as { input: { command: string } }[])[0]!.input.command.length <= 69)
})

test("stubOldToolInputs is idempotent and stable across repeated requests", () => {
  const first = fitContext(inputFor(longHistory(24)))
  const second = fitContext(inputFor(longHistory(24)))
  assert.equal(first.inputsStubbed, second.inputsStubbed)
  assert.equal(first.afterTokens, second.afterTokens)
  // A second pass over already-stubbed messages is a no-op.
  const messages = longHistory(24)
  fitContext(inputFor(messages))
  const repeat = fitContext(inputFor(messages))
  assert.equal(repeat.inputsStubbed, 0)
})

test("dominantResidualBucket picks the largest bucket with stable tie order", () => {
  assert.equal(dominantResidualBucket(undefined), undefined)
  assert.equal(dominantResidualBucket({
    oldToolResults: 0,
    recentToolResults: 0,
    toolCallInputs: 0,
    assistantText: 0,
    userText: 0,
    reasoning: 0,
    placeholders: 0,
    other: 0,
  }), undefined)
  assert.equal(dominantResidualBucket({
    oldToolResults: 10,
    recentToolResults: 20,
    toolCallInputs: 20,
    assistantText: 5,
    userText: 5,
    reasoning: 5,
    placeholders: 5,
    other: 5,
  }), "recentToolResults")
})

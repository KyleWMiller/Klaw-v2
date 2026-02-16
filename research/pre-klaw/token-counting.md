# Token Counting for Klaw

> **Decision**: Use `chars / 4` estimation for all token budgeting
> **Alternatives evaluated**: Anthropic countTokens API, tiktoken/js-tiktoken, @anthropic-ai/tokenizer

---

## Background

LLMs process text as **tokens** — subword chunks produced by Byte Pair Encoding (BPE). "tokenizer" becomes `["token", "izer"]`, common words like "the" become single tokens. Every model family has a different vocabulary, so Claude and OpenAI tokenizers produce different counts for the same text.

Klaw needs token estimation for **memory budgeting** — deciding how many memories fit in the agent's context window during pre-loading and recall. This is a guardrail, not a billing system.

---

## Options Evaluated

### 1. `chars / 4` estimation (chosen)

```typescript
const estimatedTokens = Math.ceil(text.length / 4);
```

| Aspect | Detail |
|---|---|
| **Accuracy** | ~20% error vs actual Claude tokenization |
| **Dependencies** | None |
| **Latency** | <1ms |
| **Offline** | Yes |
| **Bundle size** | 0 bytes |

This is what claude-mem uses for its context economics tracking. The error margin is managed by budgeting conservatively — target 80% of the real token limit and the 20% overestimate becomes a safety margin rather than a problem.

### 2. Anthropic `messages.countTokens` API

```typescript
const response = await client.messages.countTokens({
  model: "claude-sonnet-4-5-20250929",
  messages: [{ role: "user", content: text }],
});
```

| Aspect | Detail |
|---|---|
| **Accuracy** | 99.9% (billing-grade) |
| **Dependencies** | `@anthropic-ai/sdk` |
| **Latency** | 100-500ms per call (network round-trip) |
| **Offline** | No |
| **Cost** | Free (separate rate limits) |

The only way to get exact Claude token counts. Overkill for memory budgeting — adds 100-500ms latency to every agent spawn for negligible practical benefit. Would make sense if Klaw later needs billing/cost reporting.

### 3. `tiktoken` / `js-tiktoken` (OpenAI's tokenizer)

| Aspect | Detail |
|---|---|
| **Accuracy for Claude** | ~12% error (wrong vocabulary) |
| **Dependencies** | 1.9MB bundle (pure JS) or WASM variant |
| **Latency** | 10-100ms |
| **Offline** | Yes |
| **Gotchas** | WASM bundling issues in serverless; not designed for Claude |

Not worth it. The accuracy gain over chars/4 is marginal (12% vs 20% error) for a dependency that adds 1.9MB and is designed for the wrong model family.

### 4. `@anthropic-ai/tokenizer` (deprecated)

Official Anthropic package, but only accurate for pre-Claude-3 models. For Claude 3+ it's a "very rough approximation." Not maintained — skip entirely.

### 5. Community tokenizers (`@lenml/tokenizer-claude`, `Xenova/claude-tokenizer`)

Unofficial Claude-specific tokenizers on HuggingFace. Varying accuracy, not production-tested. Not worth the dependency risk.

---

## Why chars/4 Wins for Klaw

Klaw's token counting use cases are all **guardrails**, not billing:

| Use Case | Precision Needed | chars/4 Works? |
|---|---|---|
| Pre-load budgeting (how many memory summaries fit) | Low — conservative is fine | Yes |
| Recall hydration budgeting (how many full memories to return) | Low — same reasoning | Yes |
| Context window overflow prevention | Medium — but 20% safety margin covers it | Yes |

The conservative budgeting approach: if the real token limit is 2000, set the internal budget to 2000 and let chars/4's natural overestimate (~20%) act as the safety margin. In practice this means occasionally under-filling by ~15% — an acceptable tradeoff for zero dependencies and instant execution.

---

## What Real Projects Do

| Project | Approach | Why |
|---|---|---|
| **claude-mem** | chars/4 | Context economics tracking, not billing |
| **LangChain** | Official countTokens API | Framework-level, needs exact counts for chaining |
| **Vercel AI SDK** | Official countTokens API | Built-in token tracking with billing detail |
| **Most production apps** | countTokens for billing, chars/4 for guardrails | Two-tier approach |

---

## Edge Cases

- **Code vs prose**: Code tends to have more tokens per character (more special characters, shorter words). chars/4 underestimates for code-heavy memories. Not a concern for Klaw — memories are natural language.
- **Unicode/emoji**: Can cause unpredictable token counts. Minimal risk for a personal assistant's memory store.
- **JSON stringification**: Escaping adds overhead. When estimating metadata JSON, account for the stringified form, not the object.

---

## Implementation

```typescript
const CHARS_PER_TOKEN = 4;

function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function fitWithinBudget<T extends { content: string }>(
  items: T[],
  tokenBudget: number,
): T[] {
  const result: T[] = [];
  let used = 0;
  for (const item of items) {
    const cost = estimateTokens(item.content);
    if (used + cost > tokenBudget) break;
    result.push(item);
    used += cost;
  }
  return result;
}
```

---

## Sources

- [Anthropic Token Counting API](https://docs.anthropic.com/en/api/messages-count-tokens) — official, free, billing-accurate
- [Anthropic Token Counting Guide](https://platform.claude.com/docs/en/build-with-claude/token-counting)
- [@anthropic-ai/tokenizer (deprecated)](https://www.npmjs.com/package/@anthropic-ai/tokenizer) — pre-Claude-3 only
- [js-tiktoken](https://github.com/dqbd/tiktoken) — OpenAI's tokenizer, WASM + pure JS variants
- [gpt-tokenizer](https://www.npmjs.com/package/gpt-tokenizer) — fastest JS tokenizer, but GPT-specific
- [claude-mem TokenCalculator](https://github.com/thedotmack/claude-mem) — production chars/4 usage
- [BPE Tokenization](https://huggingface.co/learn/llm-course/chapter6/5) — HuggingFace explanation of Byte Pair Encoding

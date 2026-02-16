# Model Routing for Klaw

> **Decision**: Two-tier classifier (rule-based + Haiku fallback) with budget-aware degradation
> **Goal**: Maximize Claude Max 5X subscription by routing simple tasks to Haiku, medium to Sonnet, complex to Opus

---

## Problem

Claude Max 5X ($100/month) gives ~5x Pro usage, but it's measured in **token consumption**, not messages. Every interaction pays for: input tokens (conversation history, tools, system prompt) + output tokens (response). Opus costs ~5x more tokens-per-dollar than Haiku. Heavy Opus use exhausts the 5-hour rolling window in ~3 hours of intensive use, while Haiku-heavy workloads can sustain 15+ hours.

Klaw spawns a container agent per message. The model choice is made at spawn time — this is the natural interception point for routing.

---

## How Claude Max 5X Works

| Aspect | Detail |
|--------|--------|
| **Price** | $100/month |
| **Quota model** | Rolling 5-hour windows + weekly total cap |
| **Token accounting** | Everything counts: input, output, tool defs, conversation history |
| **Opus budget** | ~15-35 hours/week, but heavy users report 3-5 actual hours of intensive Opus |
| **Fallback** | When window exhausted, must wait for reset or downgrade model |

### API Pricing (for reference — Max uses internal token budgets, not $ billing)

| Model | Input (per 1M) | Output (per 1M) | Relative Cost |
|-------|----------------|-----------------|---------------|
| Haiku 4.5 | $1.00 | $5.00 | 1x |
| Sonnet 4.5 | $3.00 | $15.00 | 3x |
| Opus 4.6 | $5.00 | $25.00 | 5x |

The 5x cost difference means **one Opus interaction ≈ five Haiku interactions** in budget terms.

---

## Strategy: Two-Tier Classification with Budget-Aware Degradation

### Architecture Fit

```
Telegram Message
  → grammY middleware pipeline
  → Auth check
  → SQLite (store message)
  → Router
  → *** Model Classifier (NEW) ***  ← classifies before spawn
  → Container Agent (spawned with selected model)
```

The classifier lives in the router (`agent/router.ts`), runs on the host process (not in the container), and passes the model choice to the container agent via environment variable or config mount.

### Tier 1: Rule-Based Classification (Zero Latency)

Fast pattern matching that handles ~70-80% of messages with no API call.

```typescript
interface ClassificationResult {
  model: 'haiku' | 'sonnet' | 'opus'
  confidence: 'high' | 'low'
  reason: string
}

function classifyByRules(message: string, context: MessageContext): ClassificationResult {
  const lower = message.toLowerCase()
  const tokenEstimate = Math.ceil(message.length / 4)

  // --- HAIKU signals (simple, short, factual) ---

  // Very short messages (greetings, yes/no, quick questions)
  if (tokenEstimate < 30) {
    return { model: 'haiku', confidence: 'high', reason: 'short-message' }
  }

  // Simple question patterns
  const simplePatterns = [
    /^(what|when|where|who|how much|how many)\s+(is|are|was|were|does|did)\b/i,
    /^(remind|set|schedule|cancel|pause|resume|list)\b/i,
    /^(yes|no|ok|sure|thanks|thank you|got it|sounds good)\b/i,
    /\b(define|translate|convert|calculate|summarize)\b/i,
  ]
  if (simplePatterns.some(p => p.test(lower))) {
    return { model: 'haiku', confidence: 'high', reason: 'simple-pattern' }
  }

  // Task management (MCP tool calls, CRUD operations)
  const taskPatterns = [
    /\b(schedule|task|reminder|alarm|timer)\b.*\b(for|at|in|every)\b/i,
    /\b(list|show|check)\s+(my\s+)?(tasks|reminders|schedules)\b/i,
  ]
  if (taskPatterns.some(p => p.test(lower))) {
    return { model: 'haiku', confidence: 'high', reason: 'task-management' }
  }

  // --- OPUS signals (complex, analytical, creative) ---

  // Architecture and design
  const opusPatterns = [
    /\b(architect|design|evaluate|compare\s+and\s+contrast|trade-?offs?)\b/i,
    /\b(refactor|restructure|redesign|rethink|reconsider)\b/i,
    /\b(debug|diagnose|investigate|root\s+cause)\b.*\b(issue|bug|problem|error)\b/i,
    /\b(review|audit|assess)\b.*\b(code|security|architecture|system)\b/i,
    /\b(plan|strategy|approach|roadmap)\b.*\b(for|to)\b/i,
  ]
  if (opusPatterns.some(p => p.test(lower))) {
    return { model: 'opus', confidence: 'high', reason: 'complex-pattern' }
  }

  // Long messages likely contain complex context
  if (tokenEstimate > 500) {
    return { model: 'opus', confidence: 'low', reason: 'long-message' }
  }

  // --- Ambiguous → low confidence, let Tier 2 decide ---
  return { model: 'sonnet', confidence: 'low', reason: 'no-strong-signal' }
}
```

### Tier 2: Haiku Classifier (For Low-Confidence Cases)

When the rule-based classifier returns `confidence: 'low'`, ask Haiku to classify. Cost: ~100-200 input tokens + ~20 output tokens ≈ negligible.

```typescript
async function classifyByHaiku(
  message: string,
  conversationSummary: string,
): Promise<'haiku' | 'sonnet' | 'opus'> {
  const response = await anthropic.messages.create({
    model: 'claude-haiku-4-5-20250929',
    max_tokens: 20,
    system: `Classify the complexity of this user message for routing to an AI model.
Reply with exactly one word: haiku, sonnet, or opus.

haiku = simple questions, greetings, task management, factual lookups, short replies
sonnet = coding tasks, content creation, moderate analysis, multi-step but straightforward
opus = architecture design, deep debugging, complex reasoning, research synthesis, ambiguous problems

Consider the conversation context when deciding.`,
    messages: [{
      role: 'user',
      content: `Context: ${conversationSummary}\n\nMessage: ${message}`,
    }],
  })

  const choice = response.content[0].type === 'text'
    ? response.content[0].text.trim().toLowerCase()
    : 'sonnet'

  if (['haiku', 'sonnet', 'opus'].includes(choice)) {
    return choice as 'haiku' | 'sonnet' | 'opus'
  }
  return 'sonnet' // safe default
}
```

**Latency**: ~200-500ms. Acceptable because the container spawn itself takes 1-3 seconds.

**Token cost**: ~150 input + 1 output token per classification. At Haiku pricing, this is $0.000155 per classification — effectively free.

### Tier 3: Budget-Aware Degradation

Track token usage per 5-hour window. As budget depletes, shift the routing thresholds.

```typescript
interface BudgetState {
  windowStart: number          // epoch ms
  estimatedTokensUsed: number  // chars/4 estimate of all interactions in window
  modelBreakdown: {
    haiku: number
    sonnet: number
    opus: number
  }
}

type BudgetLevel = 'green' | 'yellow' | 'red'

function getBudgetLevel(state: BudgetState): BudgetLevel {
  const windowMs = 5 * 60 * 60 * 1000 // 5 hours
  const elapsed = Date.now() - state.windowStart
  const remaining = Math.max(0, windowMs - elapsed)
  const burnRate = state.estimatedTokensUsed / Math.max(elapsed, 1)
  const projectedTotal = state.estimatedTokensUsed + (burnRate * remaining)

  // These thresholds need tuning based on actual Max 5X limits
  // Start conservative, adjust based on when rate limits actually hit
  if (projectedTotal < WINDOW_BUDGET * 0.5) return 'green'
  if (projectedTotal < WINDOW_BUDGET * 0.8) return 'yellow'
  return 'red'
}

function adjustForBudget(
  model: 'haiku' | 'sonnet' | 'opus',
  budget: BudgetLevel,
): 'haiku' | 'sonnet' | 'opus' {
  if (budget === 'green') return model              // use as classified
  if (budget === 'yellow') {
    if (model === 'opus') return 'sonnet'           // downgrade opus → sonnet
    return model
  }
  // red: everything becomes haiku except explicit opus overrides
  if (model === 'opus') return 'sonnet'
  if (model === 'sonnet') return 'haiku'
  return 'haiku'
}
```

### User Override

Allow explicit model selection via message prefix. This always wins over classification.

```
!opus What are the architectural trade-offs of event sourcing vs CRUD?
!haiku What time is it in Tokyo?
!sonnet Write a function to parse CSV files
```

```typescript
function checkOverride(message: string): { model?: 'haiku' | 'sonnet' | 'opus'; text: string } {
  const match = message.match(/^!(haiku|sonnet|opus)\s+/i)
  if (match) {
    return {
      model: match[1].toLowerCase() as 'haiku' | 'sonnet' | 'opus',
      text: message.slice(match[0].length),
    }
  }
  return { text: message }
}
```

---

## Complete Routing Flow

```
Message arrives
  │
  ├─ Check for !model override → use specified model
  │
  ├─ Rule-based classification
  │   ├─ High confidence → use classified model
  │   └─ Low confidence → Haiku classifier
  │       └─ Returns haiku | sonnet | opus
  │
  ├─ Budget adjustment
  │   ├─ Green  → use as-is
  │   ├─ Yellow → downgrade opus→sonnet
  │   └─ Red    → downgrade all (opus→sonnet, sonnet→haiku)
  │
  └─ Spawn container with selected model
```

---

## What Each Model Handles

| Tier | Model | Use Cases | % of Typical Messages |
|------|-------|-----------|----------------------|
| **Simple** | Haiku 4.5 | Greetings, yes/no, task CRUD, quick lookups, reminders, simple math, status checks | ~40-50% |
| **Medium** | Sonnet 4.5 | Coding tasks, content creation, multi-step instructions, moderate analysis, most daily work | ~35-45% |
| **Complex** | Opus 4.6 | Architecture, deep debugging, research synthesis, complex reasoning, ambiguous/open-ended problems | ~10-20% |

Expected budget impact: If a naive "always Opus" approach exhausts the 5-hour window in 3 hours, this routing should extend it to 8-12+ hours by sending 40-50% of messages to Haiku (5x cheaper) and 35-45% to Sonnet (1.7x cheaper than Opus).

---

## Integration with Klaw Architecture

### New Files

```
src/
├── agent/
│   ├── router.ts          # (existing) — add model selection call
│   ├── classifier.ts      # NEW — rule-based + Haiku classifier
│   └── budget.ts          # NEW — budget tracking and degradation
```

### Config Schema Addition

```typescript
// Addition to KlawConfig schema
models: z.object({
  default: z.enum(['haiku', 'sonnet', 'opus']).default('sonnet'),
  routing: z.object({
    enabled: z.boolean().default(true),
    haikuClassifierFallback: z.boolean().default(true),
  }),
  budgetTracking: z.object({
    enabled: z.boolean().default(true),
    // Tunable thresholds — start conservative, adjust based on real limits
    yellowThreshold: z.number().default(0.5),  // % of estimated window budget
    redThreshold: z.number().default(0.8),
  }),
  // Model ID overrides (for when new models release)
  modelIds: z.object({
    haiku: z.string().default('claude-haiku-4-5-20250929'),
    sonnet: z.string().default('claude-sonnet-4-5-20250929'),
    opus: z.string().default('claude-opus-4-6'),
  }),
}).default({}),
```

### Database Addition

```sql
-- Track per-interaction token usage for budget management
CREATE TABLE token_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp TEXT NOT NULL DEFAULT (datetime('now')),
  group_folder TEXT NOT NULL,
  model TEXT NOT NULL,             -- 'haiku' | 'sonnet' | 'opus'
  classification_reason TEXT,      -- 'short-message', 'complex-pattern', 'haiku-classifier', etc.
  input_tokens_est INTEGER,       -- chars/4 estimate
  output_tokens_est INTEGER,      -- chars/4 estimate of response
  was_overridden INTEGER DEFAULT 0,  -- user used !model prefix
  was_degraded INTEGER DEFAULT 0     -- budget degradation changed the model
);

-- Index for window queries
CREATE INDEX idx_token_usage_timestamp ON token_usage(timestamp);
```

### Router Integration

```typescript
// In agent/router.ts — simplified integration point

async function routeMessage(msg: IncomingMessage, group: Group): Promise<void> {
  // 1. Check for model override
  const { model: override, text } = checkOverride(msg.text)

  // 2. Classify (if no override)
  let selectedModel: ModelTier
  let reason: string

  if (override) {
    selectedModel = override
    reason = 'user-override'
  } else {
    const classification = classifyByRules(text, { group, chatType: msg.chatType })
    if (classification.confidence === 'high' || !config.models.routing.haikuClassifierFallback) {
      selectedModel = classification.model
      reason = classification.reason
    } else {
      const summary = await getConversationSummary(group)
      selectedModel = await classifyByHaiku(text, summary)
      reason = `haiku-classifier:${selectedModel}`
    }
  }

  // 3. Budget adjustment
  const budgetLevel = getBudgetLevel(await getCurrentBudgetState())
  const finalModel = override ? selectedModel : adjustForBudget(selectedModel, budgetLevel)
  const wasDegraded = finalModel !== selectedModel

  // 4. Spawn container with model choice
  await spawnAgent(group, {
    model: config.models.modelIds[finalModel],
    // ... other spawn params
  })

  // 5. Log usage (after response received)
  // Token estimation happens post-response in IPC watcher
}
```

---

## Effort Levels (Bonus Optimization)

Opus 4.6 supports effort levels (`low`, `medium`, `high`) that control reasoning depth without switching models. This is a second axis of optimization:

| Classified as Opus, but... | Effort Level |
|---------------------------|-------------|
| Short, focused question requiring depth | `medium` |
| Multi-part, open-ended analysis | `high` |
| Budget is yellow | `medium` (instead of `high`) |

This can be added as a refinement after the core routing is working.

---

## How Others Solved This

| Project | Approach | Result |
|---------|----------|--------|
| **RouteLLM** (LMSYS) | Matrix factorization on preference data | 95% GPT-4 quality at 26% GPT-4 usage |
| **claude-router** | Rule-based + Haiku fallback (same as our Tier 1+2) | Claims 50-70% cost savings |
| **vLLM Semantic Router** | ModernBERT classifier in Rust | 10% accuracy gain, 48% latency reduction |
| **Claude Code itself** | `opusplan` = Opus plans, Sonnet executes | Built-in to the CLI |
| **OpenRouter Auto** | Analyzes prompt to select from model set | Transparent to user |
| **LiteLLM** | Fallback chains with context-window awareness | Production routing proxy |
| **Requesty** | Budget-triggered routing rules | 40% cost reduction claimed |

Klaw's approach is closest to **claude-router** — it's the right fit for a personal tool where training a ML classifier would be overkill. The rule-based tier handles the obvious cases, Haiku catches the rest, and budget degradation prevents hitting the wall.

---

## What We're NOT Doing

| Approach | Why Not |
|----------|---------|
| **ML classifier (RouteLLM, vLLM)** | Overkill for a single-user personal tool. No training data yet. Can add later if rules prove insufficient |
| **Proxy-based routing (LiteLLM, OpenRouter)** | Adds infrastructure. Klaw's host process is the natural routing point |
| **Confidence-based escalation** (try Sonnet, retry with Opus if uncertain) | Doubles latency on failed attempts. Classify upfront instead |
| **Per-message cost tracking against Anthropic's actual quota** | No API to query remaining Max quota. Estimate internally, tune thresholds empirically |

---

## MVP vs Post-MVP

### MVP (Build with initial implementation)
- Rule-based classifier (Tier 1)
- Config schema for model routing
- Model passed to container agent at spawn
- User override via `!model` prefix
- Token usage logging in SQLite

### Post-MVP
- Haiku classifier fallback (Tier 2)
- Budget tracking and degradation (Tier 3)
- Effort level optimization for Opus
- Analytics: `klaw stats` command showing model distribution, estimated savings
- Auto-tuning: adjust rule thresholds based on logged classification accuracy

---

## Calibration Plan

The biggest unknown is the actual Claude Max 5X budget per 5-hour window. The plan:

1. **Week 1**: Log all interactions with token estimates, run everything through Sonnet (the safe default). No routing yet — just classification logging.
2. **Week 2**: Analyze logs. What % would have been routed to each tier? Enable routing with conservative thresholds.
3. **Week 3+**: Tune. Track when rate limits actually hit, adjust `WINDOW_BUDGET` and degradation thresholds.

This is why the rule-based classifier returns `reason` and everything logs to SQLite — it enables data-driven tuning without rebuilding.

---

## Sources

- [Claude Max pricing](https://claude.com/pricing/max) — plan details and limits
- [Extra usage for paid plans](https://support.claude.com/en/articles/12429409-extra-usage-for-paid-claude-plans) — how quotas work
- [RouteLLM](https://github.com/lm-sys/RouteLLM) — learned routing, 95% quality at 26% cost
- [claude-router](https://github.com/0xrdan/claude-router) — Claude-specific rule+Haiku routing
- [vLLM Semantic Router](https://github.com/vllm-project/semantic-router) — ModernBERT classifier
- [Claude Code model config](https://code.claude.com/docs/en/model-config) — opusplan, effort levels, subagent models
- [LiteLLM routing](https://docs.litellm.ai/docs/routing-load-balancing) — fallback chains
- [OpenRouter auto routing](https://openrouter.ai/docs/guides/routing/routers/auto-router) — automatic model selection
- [Requesty smart routing](https://www.requesty.ai/solution/smart-routing) — budget-triggered routing
- [Claude models overview](https://platform.claude.com/docs/en/about-claude/models/overview) — capability comparison
- [LLM routing in production](https://blog.logrocket.com/llm-routing-right-model-for-requests) — classification strategies
- [Claude Code usage optimization](https://claudefa.st/blog/guide/development/usage-optimization) — practical Max tips

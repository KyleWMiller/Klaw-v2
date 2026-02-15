# Task Scheduler

Klaw can schedule tasks that run automatically on a timer. When a task fires, the scheduler spawns a fresh Claude session with the task's prompt. Claude can use all MCP tools during execution -- including `send_message` to notify you of results.

## How It Works

```
Every 60 seconds the scheduler checks for due tasks
  -> Finds tasks WHERE status = 'active' AND next_run <= now
  -> For each task: spawns claude -p with the task prompt (no session resume)
  -> Claude executes the prompt, optionally using MCP tools
  -> Result and token usage are logged to task_run_logs
  -> next_run is recalculated based on task type
  -> Once-tasks are marked 'completed' after running
```

Task executions are fully isolated from your chat session -- they don't share or corrupt your conversation history.

## Task Types

| Type | Schedule Format | Behavior |
|---|---|---|
| **cron** | Cron expression (e.g. `0 9 * * *`) | Runs on a cron schedule. Next run is computed from the expression. |
| **interval** | Seconds (e.g. `3600`) | Runs every N seconds after the last run. |
| **once** | ISO timestamp (e.g. `2026-02-15T14:00:00`) | Runs once at the specified time, then status becomes `completed`. |

## Cheat Sheet

### Scheduling Tasks

Tell Klaw what you want scheduled and it will call `schedule_task` with the right parameters.

| What you send | What happens |
|---|---|
| `Every morning at 9am, check my goals and send me a summary` | Creates a cron task: `0 9 * * *` |
| `Every hour, remind me to stretch` | Creates an interval task: `3600` seconds |
| `Tomorrow at 2pm, remind me to call the dentist` | Creates a once task: `2026-02-15T14:00:00` |
| `Every Monday at 8am, give me a weekly planning prompt` | Creates a cron task: `0 8 * * 1` |
| `Every 30 minutes during work hours, check if I have any overdue goals` | Creates a cron task: `*/30 9-17 * * 1-5` |

### Managing Tasks

| What you send | What happens |
|---|---|
| `List my scheduled tasks` | Claude calls `list_tasks` to show all tasks with status and next run time |
| `Show only active tasks` | `list_tasks` with status filter |
| `Pause the stretch reminder` | Claude calls `pause_task` -- task stops firing until resumed |
| `Resume the stretch reminder` | Claude calls `resume_task` -- recomputes next_run from schedule |
| `Cancel the dentist reminder` | Claude calls `cancel_task` -- task is permanently stopped |

### Task Lifecycle

```
active  --pause-->  paused  --resume-->  active
active  --cancel-->  cancelled
active  --runs (once type)-->  completed
```

Pausing a task preserves its schedule. When resumed, `next_run` is recalculated from the current time using the original schedule expression.

## MCP Tools

| Tool | Purpose |
|---|---|
| `schedule_task` | Create a new task (name, type, schedule, prompt) |
| `list_tasks` | List tasks, optionally filtered by status |
| `pause_task` | Pause an active task by ID |
| `resume_task` | Resume a paused task by ID (recomputes next_run) |
| `cancel_task` | Cancel a task permanently by ID |

## What Tasks Can Do

When a task fires, Claude has access to all MCP tools:

- **`send_message`** -- send you a Telegram message (most tasks will use this)
- **`store_memory` / `recall_memory`** -- read and write memories
- **`list_goals` / `complete_goal`** -- check on goals
- **`schedule_task`** -- a task can schedule other tasks

Example: a morning briefing task might recall your goals, check what's due this week, and send you a summary via `send_message`.

## Terminal Logs

When the scheduler runs, you'll see activity in the terminal:

```
[scheduler] Starting (60s interval)
[scheduler] 1 task(s) due
[scheduler] Executing task: Morning briefing (4AD871B21AF55DB6E063020011AC9E50)
[scheduler] Task Morning briefing completed in 12340ms
```

Failed tasks log errors but don't crash the scheduler:

```
[scheduler] Task Check API failed: claude exited with code 1: ...
```

## Database

Tasks are stored in the `tasks` table:

| Column | Purpose |
|---|---|
| `id` | RAW(16) primary key (SYS_GUID) |
| `name` | Short description of the task |
| `type` | cron / interval / once |
| `schedule` | The schedule expression (cron, seconds, or ISO timestamp) |
| `prompt` | CLOB -- the prompt sent to Claude when the task fires |
| `status` | active / paused / cancelled / completed |
| `last_run` | When the task last executed |
| `next_run` | When the task will next execute |

Run logs are stored in `task_run_logs`:

| Column | Purpose |
|---|---|
| `id` | RAW(16) primary key |
| `task_id` | Foreign key to tasks |
| `started_at` | When execution began |
| `completed_at` | When execution finished |
| `status` | success / error |
| `result` | CLOB -- Claude's response text |
| `tokens_used` | Total tokens (input + output) consumed |

# WhatsApp OS

An AI agent that handles property leads on WhatsApp for real estate brokerages. It replies in English, Arabic or Hindi, asks the qualifying questions, matches listings and proposes viewing times. A human agent confirms every viewing.

I built this in May 2026 as a product for Dubai brokerages. It was built and tested as a pilot version and has not been launched commercially.

## How it works

```mermaid
flowchart LR
    A[Lead on WhatsApp] --> B[Twilio webhook]
    B --> C[API: verify signature, store message]
    C --> D[Queue: BullMQ on Redis]
    D --> E[Pre-checks: opt-out, human request, spam, cost cap]
    E --> F[Agent: Claude Sonnet with 25 tools]
    F <--> G[(Postgres: listings, leads, viewings)]
    F --> H[Post-checks: prices and sizes must match the data]
    H --> I[Reply on WhatsApp]
    F --> J[Viewing request to a human agent]
```

## Design decisions

- **Opt-out comes first.** The STOP check runs before anything else, in English, Arabic and Hindi. It looks for a real request to stop, so "cancel my viewing" does not unsubscribe anyone.
- **The agent cannot book.** It proposes a viewing, and a person confirms it.
- **Prices are checked.** A reply is blocked if a price or size is not in the listing data.
- **Spending is capped.** There is a daily limit per brokerage and an hourly limit per conversation.
- **Sending is two-phase.** Each message is recorded before it is sent, and a recovery job picks up anything left pending.
- **Voice notes work.** They are transcribed with Whisper and handled like text.

## Where to look

| Path | What it holds |
|---|---|
| `apps/worker/src/agent/run.ts` | The agent loop |
| `apps/worker/src/agent/tools.ts` | The 25 tool definitions |
| `apps/worker/src/agent/pre-checks.ts`, `post-checks.ts` | Safety checks before and after the model |
| `apps/worker/src/workers/` | Background workers |
| `apps/api/src/routes/` | Webhooks, dashboard, Google Calendar sign-in |
| `packages/db/` | Schema, migrations and database functions |
| `packages/prompts/` | System prompts in three languages |

## Stack

TypeScript, Bun, Hono, BullMQ, Redis, Postgres on Supabase with pgvector, Drizzle, Claude Sonnet and Haiku, OpenAI Whisper and embeddings, Twilio, Google Calendar.

## Run the checks

```bash
bun install
bun run check
bun run typecheck
bun run test
```

Running the full system needs your own accounts for the services in `.env.example`.

## About this copy

This is the public copy of a private project. The commits from May 2026 keep their original dates and authorship. Later commits are the public README and small fixes. Before publishing I removed business documents and internal pages, and replaced a phone number and a few account identifiers throughout the history. Some code comments still refer to those private documents. The brokerage, agents and leads are made-up demo data.

I designed the system and wrote it with AI coding tools, mainly Claude Code. The commits show this.

Sai Abhinav Dunna

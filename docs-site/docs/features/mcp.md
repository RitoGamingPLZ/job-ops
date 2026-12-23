---
id: mcp
title: AI Agents (MCP)
description: Connect an AI assistant to JobOps over the Model Context Protocol to search jobs, tailor resumes and track applications.
sidebar_position: 12
---

## What it is

An MCP server at `/mcp` on your JobOps address. A connected assistant works as **you**: it sees your jobs, career library and resumes and nobody else's.

| Area     | Tools                                                                                                                                                                                         |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Account  | `get_account`, `subscribe` (when billing is on). Changing or cancelling is done in JobOps.                                                                                                    |
| Jobs     | `search_jobs`, `get_search_status`, `list_jobs`, `get_job`, `add_job`, `read_job_page`, `set_job_status`, `list_watchlist`                                                                    |
| Tracking | `list_job_notes`, `add_job_note`, `mark_applied`, `get_job_timeline`, `add_application_stage`                                                                                                 |
| Resumes  | `import_resume`, `tailor_resume`, `get_job_resume`, `render_resume_pdf`, `download_resume_pdf`, `list_resumes`, `get_profile`, `list_career_library`, `add_career_item`, `update_career_item` |
| Applying | `apply_to_job`, `get_application`, `answer_application_questions`, `cancel_application`                                                                                                       |

Settings, credentials, backups, user management and approving an application are **not** available to agents.

## Why it exists

So people can ask the assistant they already use to run their job search, within the same permissions and monthly limits as the web app.

## How to use it

### Apps with their own sign-in

1. Add `https://your-jobops.example.com/mcp` as a custom or remote MCP server in the app.
2. The app opens JobOps. Sign in, check the address it will return to, and click **Allow**.

### Apps that take a key

1. Open **Settings → AI Agents**, name the key and click **Create key**. Copy it: it is shown once.
2. Send it as a bearer token. For example, with Claude Code:

```bash
claude mcp add --transport http job-ops https://your-jobops.example.com/mcp \
  --header "Authorization: Bearer jobops_..."
```

Remove a key or connected app under **Settings → AI Agents** at any time.

### Without an account

When the server is open to everyone (`JOBOPS_OPEN_SIGNUPS_ENABLED=true`), an app with its own sign-in shows a **Create account** tab on the JobOps page it opens.

An assistant that can make web requests can also create the account itself, with your agreement. Choose the username and password with it: you need them to approve applications in JobOps.

```bash
curl -X POST https://your-jobops.example.com/api/auth/signup \
  -H "Content-Type: application/json" \
  -d '{"username":"sam","password":"a-long-password","agentKeyName":"My assistant"}'
```

`data.agentKey.token` in the reply is the key for `/mcp` and is shown once. One IP address can make 3 accounts in 30 days, so assistants that run on a shared cloud address should use the sign-in page instead.

### A new user

The assistant is told to check the career library first. If it is empty, it asks for the user's resume and sends it with `import_resume` as plain text (it reads an attached PDF or Word file itself). That sets the base resume and fills the career library, and costs one AI-writing use.

### Applying

`apply_to_job` fills in the employer's form but never sends it. Open the job in JobOps, check every answer and approve. Answers an assistant passes on are shown to you again each time a later form uses them.

### Plans and usage credit

With billing on, every account has a monthly usage credit and each use takes a price from it.

| Plan    | Price | Monthly credit |
| ------- | ----- | -------------- |
| Free    | $0    | $1             |
| Starter | $15   | $15            |
| Pro     | $40   | $40            |

A free account also gets **one search a month**, which looks for about 80 jobs: the search, three job boards and 80 scores come to $0.88 of its $1, leaving enough for about four tailored resumes. A search that fails or is cancelled before it finishes finding jobs does not use it up.

| Use                                                                       | Price  |
| ------------------------------------------------------------------------- | ------ |
| Job scored                                                                | $0.01  |
| Job-source search, or learning a new careers site                         | $0.01  |
| Search run                                                                | $0.05  |
| AI writing (resume, letter, screening) or reading an imported resume file | $0.025 |
| Ghostwriter reply                                                         | $0.05  |
| PDF export                                                                | $0.005 |
| Application                                                               | $0.20  |

AI prices are about 5 times what the AI call costs on the server's default model. An application is one charge for up to 6 fills of its form as you answer its questions, and is not charged when no browser was available. Paid plans include the server's AI model. System admins are never limited. Open sign-up is limited to 3 new accounts per IP address (or IPv6 /64) in 30 days. Agent requests are not limited by address, because everyone on one AI platform shares its addresses.

An administrator changes a plan's monthly credit and Stripe price on the **Plans** page, without a
deploy. The price shown is read from Stripe, and current subscribers keep the price they signed up at.
The free credit can be at most the Starter price ÷ 10, so one Starter subscription pays for 20 free
users; a change that breaks this, to either plan, is refused.

### Turning billing on

| Variable                                         | Effect                                                                             |
| ------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `JOBOPS_BILLING_ENABLED=true`                    | Plans, credit and Stripe on a local (invitation) server. Always on in hosted mode. |
| `JOBOPS_OPEN_SIGNUPS_ENABLED=true`               | Anyone can create a free account on a local server.                                |
| `JOBOPS_HOSTED_QUOTAS_ENABLED=true`              | Hosted mode only: enforce the credit.                                              |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`     | Stripe. Point the webhook at `/api/billing/webhook`.                               |
| `STRIPE_STARTER_PRICE_ID`, `STRIPE_PRO_PRICE_ID` | Monthly Stripe Prices of $15 and $40. Only fill prices the app does not have yet.  |
| `JOBOPS_AGENT_ACCESS=paid`                       | Only paid or granted plans can use agent tools.                                    |
| `JOBOPS_PUBLIC_BASE_URL`                         | The address used in sign-in links and checkout returns.                            |

### Giving a plan without payment

In **Invitations**, choose a plan when you create the link. For an existing user, open **Users → Manage → Plan**. A given plan needs no payment and has the same credit as the paid one.

## Common problems

- **401 from `/mcp`**: the key was removed or mistyped, or the account is disabled.
- **"Agent keys cannot use this"**: the key was used on an API route no tool uses.
- **"Agent access needs a paid plan"**: the operator set `JOBOPS_AGENT_ACCESS=paid`.
- **A search or resume seems to do nothing**: both run in the background. Ask the assistant to check the status.

## Related pages

- [Auto Apply](/docs/next/features/auto-apply)
- [Resume PDF](/docs/next/features/resume-pdf)
- [OJCP job search](/docs/next/features/ojcp)

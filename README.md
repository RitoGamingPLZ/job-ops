<div align="center">

# Job<span>Ops</span> (fork)

**One search across job boards and company careers pages. One click to tailor your CV. One place to track it all.**

You still apply to every job yourself. JobOps just makes you faster.

</div>

---

> **This is a fork of [JobOps](https://github.com/DaKheera47/job-ops) by [Shaheer Sarfaraz](https://github.com/DaKheera47) and its contributors.**
> The search, scoring, tailoring and tracking pipeline, the extractor system and most of the app come from the original project, and this fork would not exist without it. Please star and support [the original repository](https://github.com/DaKheera47/job-ops), and use its [documentation](https://jobops.dakheera47.com/docs/) for anything this README does not cover.

## What is JobOps?

JobOps searches job boards and company careers pages from one screen, rewrites your CV for each role, scores your fit, and tracks every application in one place. It does not auto-apply: recruiters can tell when applications are automated, and JobOps gives you the speed without sacrificing quality.

| Step       | What happens                                                          |
| ---------- | --------------------------------------------------------------------- |
| **Search** | Scrapes job boards and watched company careers pages                  |
| **Score**  | AI ranks each job 0-100 against your profile                          |
| **Tailor** | Generates a rewritten CV matched to each job description              |
| **Export** | Creates a polished PDF locally with Typst or LaTeX                    |
| **Track**  | Connects to Gmail and auto-detects interviews, offers, and rejections |

---

## What this fork changes

The original is a single self-hosted app. This fork keeps that app and reshapes it to run as a small multi-user service on Cloudflare, with a much larger careers-page watchlist.

### Runs on Cloudflare

- **Durable Objects instead of one container with a database file.** Each user gets their own `AppStore` (SQLite inside a Durable Object) running the Express API, and one shared `ScrapeCoordinator` queues scrapes so each company and title is fetched at most once every 24 hours for everyone. See the [migration plan](docs/cloudflare-migration-plan.md).
- **Stateless scraper containers** for work a Worker cannot do (Playwright browsing, the jobspy extractor, PDF rendering). One container runs the careers-page crawler and learner.
- **Auto-deploy.** A push to `main` builds the app and docs and deploys them with GitHub Actions. The original Docker Compose setup is still in the repository.

### Many users, one operator

- Invited users each get a private workspace; they bring their own API keys, and the operator's server credentials are never used on their behalf.
- Outbound requests to user-supplied URLs go through a guarded fetch, and expensive endpoints are rate-limited.
- The system admin is a console for users and global settings, not a job-search account.
- Gemini is the default AI provider for new users.

### A watchlist of careers pages

The Watchlist saves a company's careers source and re-checks it over time. This fork adds:

- **Many more sources.** Adapters for Greenhouse, Lever, Ashby, Workday, Oracle, SmartRecruiters, BambooHR, Eightfold, Amazon, Apple, Google and Meta, plus a curated catalog of companies and predefined groups (tech tiers, work-life balance, finance, logistics, food safety, and more).
- **A generic careers-site crawler.** For a company with no known ATS, JobOps learns a **recipe** for the site: a sitemap or listing page, the job URL pattern, and how to read each posting (JSON-LD where present, selectors otherwise). Sites that publish a sitemap with JSON-LD need no AI at all; others are learned once with an LLM and verified before the recipe is saved.
- **Shared recipes with a quality gate.** Recipes are shared across users per site. A recipe that lists too few postings, such as one that matches a single page, is rejected, and older ones are relearned automatically.
- **Search controls and extra fields.** Learned filters (keyword, location, team) and fields such as salary and deadline are applied from the user's own source URL.
- **Background crawling.** Crawls run in the container on a 60-second budget with a per-site cap, so a slow site never blocks a request.

### Smaller changes

- Reactive Resume integration removed: PDFs render locally with Typst or LaTeX, and the built-in resume editor is the only source.
- The Dockerfile installs Chromium so the self-hosted image can crawl pages that need a browser.
- Hosted-plan pricing, trending badges and upstream analytics were removed from this README.

---

## Quick Start (self-hosting)

```bash
git clone https://github.com/RitoGamingPLZ/job-ops.git
cd job-ops
docker compose up -d
```

Open `http://localhost:3005` and follow the onboarding wizard. The [original self-hosting guide](https://jobops.dakheera47.com/docs/getting-started/self-hosting) applies, with the differences above. The Cloudflare deployment is described in [`docs/cloudflare-migration-plan.md`](docs/cloudflare-migration-plan.md) and `.github/workflows/deploy-cloudflare.yml`.

---

## Supported sources

- **Job boards:** LinkedIn and Indeed (via jobspy), Adzuna, Hiring Cafe, Jobindex, FreeHire.
- **Careers pages (Watchlist):** the ATS and company adapters above, and any other careers site through the learned-recipe crawler.

Custom extractors can be added in TypeScript. See the [extractor docs](https://jobops.dakheera47.com/docs/extractors/overview).

---

## Post-application tracking

Connect your Gmail and JobOps watches for recruiter replies and updates the application status (interviewing, rejected) automatically. See the [tracking docs](https://jobops.dakheera47.com/docs/features/post-application-tracking).

---

## AI providers

Works with the provider you already use: Gemini, OpenAI, Claude (Anthropic), OpenRouter, GLM / Zhipu AI, LiteLLM, Codex, Atlas Cloud, Requesty, API Route, or any OpenAI-compatible endpoint (Ollama, LM Studio, and others).

---

## Documentation

- [Feature overview](docs-site/docs/features/overview.md) and [Watchlist](docs-site/docs/features/watchlist.md), in this repository
- [Careers-site recipe design](docs/careers-site-recipe-implementation-plan.md)
- [Cloudflare migration plan](docs/cloudflare-migration-plan.md)
- [Original documentation](https://jobops.dakheera47.com/docs/) for everything inherited from upstream

---

## Contributing

See [`CONTRIBUTING.md`](./CONTRIBUTING.md). Changes that are not specific to this fork are welcome upstream too.

---

## Credits

- **[JobOps](https://github.com/DaKheera47/job-ops)** by [Shaheer Sarfaraz](https://github.com/DaKheera47) and [its contributors](https://github.com/DaKheera47/job-ops/graphs/contributors): the original project this fork is built on.
- **[JobSpy](https://github.com/Bunsly/JobSpy)**: the multi-source scraping library behind the jobspy extractor.

## License

**AGPLv3 + Commons Clause**, the same as the original. You can self-host, use and modify JobOps freely. You cannot sell the software itself or offer paid hosted services whose value substantially comes from JobOps. See [LICENSE](LICENSE).

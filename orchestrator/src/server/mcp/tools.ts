/**
 * The MCP tools. Each one is a thin call into the REST API, so validation, permissions, rate limits,
 * tenant scoping and usage limits apply to agents exactly as they do to the web app. The `routes`
 * listed here are also the only ones an agent key can reach (see `isAgentRoute`).
 */
import {
  ACTION_PRICE_MILLS,
  APPLICATION_STAGES,
  type HostedUsageAction,
  isTargeted,
  type Job,
} from "@shared/types";

export interface ApiReply {
  status: number;
  contentType: string;
  body: Buffer;
}

export interface ToolContext {
  /** Call the API as the agent's user. Returns the response's `data`; throws on an error. */
  api(method: string, path: string, body?: unknown): Promise<unknown>;
  raw(method: string, path: string): Promise<ApiReply>;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  readOnly?: boolean;
  routes: string[];
  run(args: Record<string, unknown>, context: ToolContext): Promise<unknown>;
}

const string = (description: string) => ({ type: "string", description });
const object = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object" as const,
  properties,
  ...(required.length ? { required } : {}),
});
const stringList = { type: "array", items: { type: "string" } };

/** A use's price in dollars, as tool descriptions show it: $0.01, $0.025, $0.20. */
const price = (action: HostedUsageAction) =>
  `$${(ACTION_PRICE_MILLS[action] / 1_000).toFixed(3).replace(/0$/, "")}`;

const jobId = { jobId: string("Job id, from list_jobs.") };

/** A required path segment from the arguments, encoded so it cannot change the route. */
function segment(args: Record<string, unknown>, name: string): string {
  const raw = args[name];
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) throw new Error(`${name} is required`);
  if (value === "." || value === "..") throw new Error(`Invalid ${name}`);
  return encodeURIComponent(value);
}

/** A tool that is exactly one API call, with every argument not in the path as the body. */
function call(
  name: string,
  description: string,
  route: string,
  inputSchema: McpTool["inputSchema"],
): McpTool {
  const [method, template] = route.split(" ");
  const params = [...template.matchAll(/:(\w+)/g)].map((match) => match[1]);
  return {
    name,
    description,
    inputSchema,
    readOnly: method === "GET",
    routes: [route],
    run: (args, context) => {
      const path = template.replace(/:(\w+)/g, (_, param) => segment(args, param));
      const body = Object.fromEntries(
        Object.entries(args).filter(([key]) => !params.includes(key)),
      );
      return context.api(method, path, method === "GET" ? undefined : body);
    },
  };
}

export const MCP_TOOLS: McpTool[] = [
  // ---- Account and subscription ----
  call(
    "get_account",
    "The plan, subscription, and this month's usage credit and spending (in mills, thousandths of a dollar). All uses share that one credit: each action's limit is what is left or what the whole credit would buy if spent on it alone, not a separate allowance, so report the credit and spending.",
    "GET /api/billing/status",
    object({}),
  ),
  call(
    "subscribe",
    `Get a secure checkout link for a monthly plan, starter or pro. get_account lists each plan's price, and a plan gives that much usage credit a month. A free account gets one search a month, of about 80 jobs. Per use: job scored ${price("job_score")}, search run ${price("pipeline_run")} plus ${price("job_search")} per job source, tailored resume ${price("tailoring")}, application ${price("application")}. Scoring and resume tailoring are free for a user who saved their own AI key. Give the link to the user to pay. A new link replaces any earlier one.`,
    "POST /api/billing/checkout",
    object({ plan: { type: "string", enum: ["starter", "pro"] } }, ["plan"]),
  ),

  // ---- Finding and tracking jobs ----
  call(
    "search_jobs",
    "Start a job search across the job boards; found jobs are scored and the best get tailored resumes. Runs in the background: poll get_search_status.",
    "POST /api/pipeline/run",
    object({
      searchTerms: { ...stringList, description: "Job titles to search for." },
      country: string("Country name, for example 'united kingdom'."),
      cityLocations: { ...stringList, description: "Cities to search in." },
      workplaceTypes: {
        type: "array",
        items: { type: "string", enum: ["remote", "hybrid", "onsite"] },
      },
      topN: { type: "integer", minimum: 1, maximum: 50 },
      minSuitabilityScore: { type: "integer", minimum: 0, maximum: 100 },
    }),
  ),
  call(
    "get_search_status",
    "Whether a job search is running, and how the last one went.",
    "GET /api/pipeline/status",
    object({}),
  ),
  {
    name: "list_jobs",
    description:
      "List the user's jobs. Filter by status: discovered, processing, ready, applied, in_progress, skipped, expired.",
    inputSchema: object({
      status: string("One status, or several separated by commas."),
      limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 50." },
    }),
    readOnly: true,
    routes: ["GET /api/jobs"],
    run: async (args, context) => {
      const query =
        typeof args.status === "string" ? `?status=${encodeURIComponent(args.status)}` : "";
      const data = (await context.api("GET", `/api/jobs${query}`)) as {
        jobs: unknown[];
        total: number;
        byStatus: unknown;
      };
      const limit = Math.min(200, Math.max(1, Number(args.limit) || 50));
      return { jobs: data.jobs.slice(0, limit), total: data.total, byStatus: data.byStatus };
    },
  },
  call(
    "get_job",
    "Everything about one job, including its description and suitability score.",
    "GET /api/jobs/:jobId",
    object(jobId, ["jobId"]),
  ),
  call(
    "add_job",
    "Add a job the user found. Needs the title, employer, posting URL and the full description.",
    "POST /api/manual-jobs/import",
    object(
      {
        job: object(
          {
            title: string("Job title."),
            employer: string("Company name."),
            jobUrl: string("Posting URL."),
            jobDescription: string("Full job description text."),
            applicationLink: string("Where to apply, if different."),
            location: string("Location."),
            salary: string("Salary as written."),
          },
          ["title", "employer", "jobUrl", "jobDescription"],
        ),
        skipTailoring: { type: "boolean", description: "Save without writing a resume." },
      },
      ["job"],
    ),
  ),
  call(
    "read_job_page",
    "Fetch the content of a job posting URL, to fill in add_job.",
    "POST /api/manual-jobs/fetch",
    object({ url: string("Posting URL.") }, ["url"]),
  ),
  call(
    "set_job_status",
    "Skip or expire a job, or put it back to discovered.",
    "PATCH /api/jobs/:jobId",
    object({ ...jobId, status: { type: "string", enum: ["discovered", "skipped", "expired"] } }, [
      "jobId",
      "status",
    ]),
  ),
  call(
    "list_job_notes",
    "Notes saved on a job.",
    "GET /api/jobs/:jobId/notes",
    object(jobId, ["jobId"]),
  ),
  call(
    "add_job_note",
    "Save a note on a job, such as research or interview preparation.",
    "POST /api/jobs/:jobId/notes",
    object({ ...jobId, title: string("Short title."), content: string("Note text.") }, [
      "jobId",
      "title",
      "content",
    ]),
  ),
  call(
    "mark_applied",
    "Record that the user has applied to a job themselves. Does not send anything.",
    "POST /api/jobs/:jobId/apply",
    object(jobId, ["jobId"]),
  ),
  call(
    "get_job_timeline",
    "A job's application stages so far.",
    "GET /api/jobs/:jobId/events",
    object(jobId, ["jobId"]),
  ),
  call(
    "add_application_stage",
    "Record progress after applying, such as an interview or an offer.",
    "POST /api/jobs/:jobId/stages",
    object({ ...jobId, toStage: { type: "string", enum: [...APPLICATION_STAGES] } }, [
      "jobId",
      "toStage",
    ]),
  ),

  // ---- Resumes ----
  {
    name: "import_resume",
    description: `Set up a new user from their resume: it becomes their base resume, and its roles, duties, projects, skills and education become their career library. Ask the user for their resume first. Pass it as plain text: if they attach a PDF or Word file, read it and pass its full text. It replaces any base resume they already have, so for an existing user only do this when they ask. Takes ${price("tailoring")} of credit. Then call list_career_library and check the facts with the user.`,
    inputSchema: object({ text: string("The whole resume as plain text.") }, ["text"]),
    routes: ["POST /api/design-resume/import/file"],
    run: async (args, context) => {
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text) throw new Error("text is required");
      await context.api("POST", "/api/design-resume/import/file", {
        fileName: "resume.txt",
        mediaType: "text/plain",
        dataBase64: Buffer.from(text, "utf8").toString("base64"),
      });
      return {
        imported: true,
        next: "Call list_career_library and check the facts with the user before searching or tailoring.",
      };
    },
  },
  {
    name: "tailor_resume",
    description:
      "Write (or rewrite) a resume tailored to one job, using only facts from the user's career library. Runs in the background: poll get_job until its status is no longer 'processing', then get_job_resume.",
    inputSchema: object(jobId, ["jobId"]),
    routes: [
      "GET /api/jobs/:jobId",
      "POST /api/jobs/:jobId/target",
      "POST /api/jobs/:jobId/regenerate-resume",
    ],
    run: async (args, context) => {
      const path = `/api/jobs/${segment(args, "jobId")}`;
      const job = (await context.api("GET", path)) as Job;
      const action = isTargeted(job) ? "regenerate-resume" : "target";
      const updated = (await context.api("POST", `${path}/${action}`, {})) as Job;
      return {
        jobId: updated.id,
        status: updated.status,
        next: "Poll get_job, then get_job_resume.",
      };
    },
  },
  call(
    "get_job_resume",
    "The resume document saved for one job.",
    "GET /api/jobs/:jobId/resume",
    object(jobId, ["jobId"]),
  ),
  call(
    "render_resume_pdf",
    "Render the job's resume to PDF. Then use download_resume_pdf.",
    "POST /api/jobs/:jobId/generate-pdf",
    object(jobId, ["jobId"]),
  ),
  {
    name: "download_resume_pdf",
    description: "The job's resume PDF file.",
    inputSchema: object(jobId, ["jobId"]),
    readOnly: true,
    routes: ["GET /api/jobs/:jobId/pdf"],
    run: (args, context) => context.raw("GET", `/api/jobs/${segment(args, "jobId")}/pdf`),
  },
  call("list_resumes", "Every saved job resume.", "GET /api/resumes", object({})),
  call("get_profile", "The user's base resume profile.", "GET /api/profile", object({})),
  call(
    "list_career_library",
    "The facts resumes are written from: roles, duties, projects, skills and education.",
    "GET /api/library",
    object({}),
  ),
  call(
    "add_career_item",
    "Add a fact to the career library. Add only what the user has told you is true.",
    "POST /api/experience-bullets",
    object(
      {
        kind: {
          type: "string",
          enum: [
            "role",
            "bullet",
            "project",
            "project_point",
            "skill",
            "education",
            "education_point",
            "certification",
            "award",
          ],
        },
        text: string("The duty, job title, project name or skill group name."),
        parentId: string("The role or project a duty or point belongs to."),
        data: { type: "object", description: "For example company, period or keywords." },
      },
      ["kind", "text"],
    ),
  ),
  call(
    "update_career_item",
    "Correct or reword a fact in the career library.",
    "PATCH /api/experience-bullets/:itemId",
    object(
      { itemId: string("Library item id."), text: string("New text."), data: { type: "object" } },
      ["itemId"],
    ),
  ),

  // ---- Applying ----
  call(
    "apply_to_job",
    "Fill in the employer's application form for a job that has a resume. It never submits on its own: the user reviews and approves in Job Ops. Runs in the background: poll get_application.",
    "POST /api/apply/jobs/:jobId/attempts",
    object(jobId, ["jobId"]),
  ),
  call(
    "get_application",
    "Progress of the latest application for a job, including questions that need the user.",
    "GET /api/apply/jobs/:jobId/attempts/latest",
    object(jobId, ["jobId"]),
  ),
  {
    name: "answer_application_questions",
    description:
      "Answer an application's missing questions (status needs_input). Ask the user; never guess. questionKey, label, control and options come from get_application's missingFields.",
    inputSchema: object(
      {
        attemptId: string("Application id from get_application."),
        answers: {
          type: "array",
          items: object(
            {
              questionKey: string("From missingFields."),
              label: string("From missingFields."),
              control: string("From missingFields."),
              options: stringList,
              answer: string("The user's answer."),
            },
            ["questionKey", "label", "control", "answer"],
          ),
        },
      },
      ["attemptId", "answers"],
    ),
    routes: ["POST /api/apply/attempts/:attemptId/answers"],
    run: (args, context) =>
      context.api("POST", `/api/apply/attempts/${segment(args, "attemptId")}/answers`, {
        answers: args.answers,
      }),
  },
  call(
    "cancel_application",
    "Cancel an application that has not been sent.",
    "POST /api/apply/attempts/:attemptId/cancel",
    object({ attemptId: string("Application id.") }, ["attemptId"]),
  ),
  call(
    "list_watchlist",
    "Companies the user is watching for new openings.",
    "GET /api/watchlist/sources",
    object({}),
  ),
];

const AGENT_ROUTES = [...new Set(MCP_TOOLS.flatMap((tool) => tool.routes))].map((route) => {
  const [method, template] = route.split(" ");
  return { method, pattern: new RegExp(`^${template.replace(/:\w+/g, "[^/]+")}$`, "i") };
});

/** Whether an agent key may call this route. Everything else needs the person's own session. */
export function isAgentRoute(method: string, path: string): boolean {
  return AGENT_ROUTES.some((route) => route.method === method && route.pattern.test(path));
}

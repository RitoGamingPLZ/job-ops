import { getItemLines } from "@shared/resume-links";
import type { ResumeV5Document } from "@shared/types";
import { describe, expect, it } from "vitest";
import { buildDefaultResumeDocument } from "./resume-document/document";
import {
  budgetDuties,
  dutyCapForRole,
  periodRecency,
  pickLines,
  shapeBaseExperience,
  sortByRecency,
} from "./resume-shaping";

describe("periodRecency / sortByRecency", () => {
  it("ranks a current role first, then by end date, then by start date", () => {
    const periods = [
      "2015 – 2018",
      "Jan 2022 – Present",
      "2019 – 2021",
      "2010 – 2018",
      "Mar 2021 - Dec 2021",
    ];
    expect(sortByRecency(periods, (p) => p)).toEqual([
      "Jan 2022 – Present",
      "Mar 2021 - Dec 2021",
      "2019 – 2021",
      "2015 – 2018",
      "2010 – 2018",
    ]);
  });

  it("treats a lone year as a role that started and ended then, and keeps undated items last in order", () => {
    expect(periodRecency("2020")).toEqual({ end: 2020 * 12 + 11, start: 2020 * 12 + 11 });
    expect(periodRecency("Summer")).toBeNull();
    expect(sortByRecency(["b", "2020", "a"], (p) => p)).toEqual(["2020", "b", "a"]);
  });
});

describe("budgetDuties", () => {
  it("never allows more than 4 duties for a role", () => {
    expect(budgetDuties([9, 6, 2])).toEqual([4, 4, 2]);
  });

  it("gives a role fewer duties the further down the list it sits", () => {
    expect([0, 1, 2, 3, 4, 9].map(dutyCapForRole)).toEqual([4, 4, 3, 2, 1, 1]);
  });

  it("takes duties from the oldest roles first once the resume would pass two pages", () => {
    // 6 x 4 = 24 wanted; 20 fit, and no role drops below 1.
    const allowed = budgetDuties([4, 4, 4, 4, 4, 4]);
    expect(allowed.reduce((sum, count) => sum + count, 0)).toBe(20);
    expect(allowed).toEqual([4, 4, 4, 4, 3, 1]);
  });

  it("leaves a short resume alone and does not invent duties", () => {
    expect(budgetDuties([3, 1, 0])).toEqual([3, 1, 0]);
  });
});

describe("pickLines", () => {
  const lines = [
    "Wrote docs",
    "Built React dashboards",
    "Ran the standup",
    "Optimised SQL queries",
    "Hired",
  ].map((text) => ({ text }));

  it("keeps the lines that match the job, in their original order", () => {
    expect(pickLines(lines, "We need React and SQL experience", 2).map((l) => l.text)).toEqual([
      "Built React dashboards",
      "Optimised SQL queries",
    ]);
  });

  it("can list the kept lines best match first", () => {
    expect(
      pickLines(lines, "Optimised SQL queries for React dashboards", 3, true).map((l) => l.text),
    ).toEqual(["Optimised SQL queries", "Built React dashboards", "Wrote docs"]);
    // Even a short list is ranked.
    expect(pickLines(lines.slice(0, 2), "React", 5, true).map((l) => l.text)).toEqual([
      "Built React dashboards",
      "Wrote docs",
    ]);
  });

  it("returns everything when there are few enough lines", () => {
    expect(pickLines(lines, "", 10)).toHaveLength(5);
  });
});

describe("shapeBaseExperience", () => {
  const role = (id: string, company: string, period: string, duties: string[]) => ({
    id,
    hidden: false,
    company,
    position: "Engineer",
    period,
    location: "",
    website: { url: "", label: "" },
    description: `<ul>${duties.map((duty) => `<li>${duty}</li>`).join("")}</ul>`,
    roles: [],
  });
  const duties = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => `${prefix} duty ${i + 1}`);

  it("orders roles most recent first and keeps fewer duties for each older role", () => {
    const document = buildDefaultResumeDocument() as ResumeV5Document;
    document.sections.experience.items = [
      role("old", "Old Co", "2012 – 2015", duties("old", 8)),
      role("new", "New Co", "2023 – Present", duties("new", 8)),
      role("mid", "Mid Co", "2018 – 2022", duties("mid", 8)),
      role("first", "First Co", "2016 – 2017", duties("first", 8)),
    ];

    const shaped = shapeBaseExperience(document, "").sections.experience.items;

    expect(shaped.map((item) => item.id)).toEqual(["new", "mid", "first", "old"]);
    expect(shaped.map((item) => getItemLines(item as never).length)).toEqual([4, 4, 3, 2]);
  });

  it("keeps one point under each education, the one that best matches the job", () => {
    const document = buildDefaultResumeDocument() as ResumeV5Document;
    document.sections.education.items = [
      {
        id: "edu",
        hidden: false,
        school: "Uni",
        degree: "BSc",
        area: "",
        grade: "",
        period: "2016",
        location: "",
        website: { url: "", label: "" },
        description:
          "<ul><li>Choir society</li><li>Built a Kubernetes scheduler as a final-year project</li><li>Rowing</li></ul>",
      },
    ] as ResumeV5Document["sections"]["education"]["items"];

    const lines = getItemLines(
      shapeBaseExperience(document, "Kubernetes engineer").sections.education.items[0] as never,
    );

    expect(lines.map((line) => line.text)).toEqual([
      "Built a Kubernetes scheduler as a final-year project",
    ]);
  });

  it("keeps the duties that best match the job and leaves short roles whole", () => {
    const document = buildDefaultResumeDocument() as ResumeV5Document;
    document.sections.experience.items = [
      role("a", "A", "2020 – Present", [
        "Managed budgets",
        "Built Kubernetes clusters",
        "Organised events",
        "Wrote Terraform modules",
        "Answered email",
        "Operated Kubernetes in production",
      ]),
      role("b", "B", "2018 – 2020", ["Only duty"]),
    ];

    const shaped = shapeBaseExperience(document, "Kubernetes and Terraform engineer").sections
      .experience.items;

    expect(getItemLines(shaped[0] as never).map((line) => line.text)).toEqual([
      "Managed budgets",
      "Built Kubernetes clusters",
      "Wrote Terraform modules",
      "Operated Kubernetes in production",
    ]);
    expect(getItemLines(shaped[1] as never)).toHaveLength(1);
  });
});

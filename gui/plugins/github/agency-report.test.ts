import { describe, expect, it, vi } from "vitest";
import { reviewAgencyReport } from "./agency-report.js";

const draft = {
  kind: "bug" as const,
  title: "Report panel stalls",
  details:
    "Expected the review panel to open. Actual result: it spins. Reproduced on Linux.",
  searchTerms: "report panel stalls",
};
const repo = "getwinharris/agency";
const issue = (number: number, title: string, state: "open" | "closed") => ({
  number,
  title,
  state,
  html_url: `https://github.com/${repo}/issues/${number}`,
});
const listedIssue = (
  number: number,
  title: string,
  state: "open" | "closed",
) => ({
  ...issue(number, title, state),
  isPullRequest: false,
});
const listEndpoint = `repos/${repo}/issues`;
function fakeGh(search = results([]), pages: unknown[][] = [[]]) {
  return vi.fn(async (args: string[]) => {
    if (args.includes("search/issues")) return search;
    const page = Number(args.find((arg) => arg.startsWith("page="))?.slice(5));
    if (args.includes(listEndpoint) && pages[page - 1]) {
      return JSON.stringify(pages[page - 1]);
    }
    throw new Error("Unexpected request");
  });
}

function results(items: unknown[], total = items.length, incomplete = false) {
  return JSON.stringify({
    items,
    total_count: total,
    incomplete_results: incomplete,
  });
}

describe("Agency report review", () => {
  it("searches both states with a scoped GET and prepares a user-submit link, no writes", async () => {
    const gh = fakeGh();
    const prepared = await reviewAgencyReport(gh, draft);
    expect(prepared.repository).toBe(repo);
    expect(prepared.matches).toEqual([]);
    const link = new URL(prepared.reviewUrl!);
    expect(link.origin).toBe("https://github.com");
    expect(link.pathname).toBe(`/${repo}/issues/new`);
    expect(link.searchParams.get("title")).toBe(draft.title);
    expect(link.searchParams.get("body")).toBe(prepared.body);
    expect(prepared.body).toContain("## Bug report");
    expect(gh).toHaveBeenCalledWith(
      [
        "api",
        "--hostname",
        "github.com",
        "--method",
        "GET",
        "search/issues",
        "-f",
        'q=repo:getwinharris/agency is:issue in:title "report" "panel" "stalls"',
        "-F",
        "per_page=30",
      ],
      10_000,
    );
    const args = gh.mock.calls.flatMap(([args]) => args);
    expect(args).not.toContain(draft.details);
    expect(args.some((arg) => arg.includes(draft.title))).toBe(false);
    expect(gh).toHaveBeenCalledTimes(2);
  });

  it("prepares a feature body and returns fuzzy suggestions without posting", async () => {
    const gh = fakeGh(results([issue(17, "Report panel for mobile", "open")]));
    const prepared = await reviewAgencyReport(gh, {
      ...draft,
      kind: "feature",
      title: "Improve report panel for tablets",
    });
    expect(prepared.body).toContain("## Feature request");
    expect(prepared.matches).toEqual([
      {
        number: 17,
        title: "Report panel for mobile",
        state: "open",
        url: `https://github.com/${repo}/issues/17`,
        exactTitle: false,
      },
    ]);
    expect(prepared.reviewUrl).not.toBeNull();
  });

  it("suppresses creation on an exact normalized open or closed match", async () => {
    const existing = listedIssue(23, " REPORT  panel stalls! ", "closed");
    const gh = fakeGh(
      results([
        issue(17, "Report panel for mobile", "open"),
        issue(23, " REPORT  panel stalls! ", "closed"),
      ]),
      [[existing]],
    );
    const prepared = await reviewAgencyReport(gh, draft);
    expect(prepared.reviewUrl).toBeNull();
    expect(prepared.matches).toHaveLength(2);
    expect(prepared.matches[0]).toEqual({
      number: 23,
      title: "REPORT  panel stalls!",
      state: "closed",
      url: `https://github.com/${repo}/issues/23`,
      exactTitle: true,
    });
  });

  it("finds an exact closed issue on page two even when related keywords miss it", async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) =>
      listedIssue(i + 1, "Existing issue " + (i + 1), "open"),
    );
    // PRs appear in the repository issues endpoint but are not issue matches.
    firstPage[0] = {
      ...listedIssue(1, draft.title, "open"),
      html_url: `https://github.com/${repo}/pull/1`,
      isPullRequest: true,
    };
    const exact = listedIssue(101, " REPORT panel stalls! ", "closed");
    const gh = fakeGh(results([issue(18, "Window hangs", "open")]), [
      firstPage,
      [exact],
    ]);
    const prepared = await reviewAgencyReport(gh, {
      ...draft,
      searchTerms: "window hangs",
    });
    expect(prepared.reviewUrl).toBeNull();
    expect(
      prepared.matches.map((match) => [match.number, match.exactTitle]),
    ).toEqual([
      [101, true],
      [18, false],
    ]);
    expect(gh.mock.calls.flatMap(([args]) => args)).toEqual(
      expect.arrayContaining(["state=all", "page=1", "page=2"]),
    );
    expect(
      gh.mock.calls
        .flatMap(([args]) => args)
        .some(
          (arg) => arg.includes(draft.title) || arg.includes(draft.details),
        ),
    ).toBe(false);
  });

  it("ignores exact title PR-only rows and terminates on a short page", async () => {
    const gh = fakeGh(results([]), [
      [
        {
          ...listedIssue(1, draft.title, "open"),
          html_url: `https://github.com/${repo}/pull/1`,
          isPullRequest: true,
        },
      ],
    ]);
    const prepared = await reviewAgencyReport(gh, draft);
    expect(prepared.reviewUrl).not.toBeNull();
    expect(prepared.matches).toEqual([]);
    expect(gh).toHaveBeenCalledTimes(2);
  });

  it("fails closed on repeated issues or on an unresolved pagination cap", async () => {
    const pages = Array.from({ length: 10 }, (_, page) =>
      Array.from({ length: 100 }, (_, i) =>
        listedIssue(page * 100 + i + 1, "Existing issue", "open"),
      ),
    );
    for (const incomplete of [pages, [pages[0]!, [pages[0]![0]!]]]) {
      const gh = fakeGh(results([]), incomplete);
      await expect(reviewAgencyReport(gh, draft)).rejects.toThrow(
        /Could not fully check Agency issue titles/,
      );
      expect(gh.mock.calls.every(([args]) => args.includes(listEndpoint))).toBe(
        true,
      );
      expect(gh.mock.calls.length).toBeLessThanOrEqual(10);
    }
  });

  it.each([
    results([], 1, true),
    results([], 31),
    results([
      {
        ...issue(3, "report panel stalls", "open"),
        html_url: "https://example.test/issues/3",
      },
    ]),
    results([{ ...issue(3, "report panel stalls", "open"), pull_request: {} }]),
    results([issue(3, "test", "open"), issue(3, "test", "open")]),
    "not JSON",
  ])("stops when search is incomplete or malformed", async (response) => {
    const gh = fakeGh(response);
    await expect(reviewAgencyReport(gh, draft)).rejects.toThrow(
      /Could not fully check/,
    );
  });

  it("fails closed on GitHub outages or missing access without returning subprocess details", async () => {
    const gh = vi
      .fn()
      .mockRejectedValue(new Error("private upstream diagnostic"));
    await expect(reviewAgencyReport(gh, draft)).rejects.toThrow(
      "Could not check Agency issues. Check that the GitHub CLI is signed in and retry.",
    );
  });

  it.each([
    { searchTerms: 'repo:someone/else -"x"' },
    { details: "token=synthetic-secret" },
    { details: "alice@example.test" },
    { details: "API key: synthetic-secret" },
    { title: "  " },
  ])("rejects unsafe or blank input before calling GitHub", async (changes) => {
    const gh = fakeGh();
    await expect(
      reviewAgencyReport(gh, { ...draft, ...changes }),
    ).rejects.toThrow();
    expect(gh).not.toHaveBeenCalled();
  });
});

import { describe, expect, it, vi } from "vitest";
import { reviewAgencyReport } from "./agency-report.js";

const draft = {
  kind: "bug" as const,
  title: "Report panel stalls",
  details: "Expected the review panel to open. Actual result: it spins. Reproduced on Linux.",
  searchTerms: "report panel stalls",
};
const repo = "getwinharris/agency";
const issue = (number: number, title: string, state: "open" | "closed") => ({
  number,
  title,
  state,
  html_url: `https://github.com/${repo}/issues/${number}`,
});
function results(items: unknown[], total = items.length, incomplete = false) {
  return JSON.stringify({ items, total_count: total, incomplete_results: incomplete });
}

describe("Agency report review", () => {
  it("searches both states with a scoped GET and prepares a user-submit link, no writes", async () => {
    const gh = vi.fn().mockResolvedValue(results([]));
    const prepared = await reviewAgencyReport(gh, draft);
    expect(prepared.repository).toBe(repo);
    expect(prepared.matches).toEqual([]);
    const link = new URL(prepared.reviewUrl!);
    expect(link.origin).toBe("https://github.com");
    expect(link.pathname).toBe(`/${repo}/issues/new`);
    expect(link.searchParams.get("title")).toBe(draft.title);
    expect(link.searchParams.get("body")).toBe(prepared.body);
    expect(prepared.body).toContain("## Bug report");
    expect(gh).toHaveBeenCalledExactlyOnceWith([
      "api", "--hostname", "github.com", "--method", "GET", "search/issues",
      "-f", 'q=repo:getwinharris/agency is:issue in:title "report" "panel" "stalls"',
      "-F", "per_page=30",
    ], 10_000);
    expect(gh.mock.calls[0]?.flat()).not.toContain(draft.details);
  });

  it("prepares a feature body and returns fuzzy suggestions without posting", async () => {
    const gh = vi.fn().mockResolvedValue(results([issue(17, "Report panel for mobile", "open")]));
    const prepared = await reviewAgencyReport(gh, {
      ...draft, kind: "feature", title: "Improve report panel for tablets",
    });
    expect(prepared.body).toContain("## Feature request");
    expect(prepared.matches).toEqual([
      { number: 17, title: "Report panel for mobile", state: "open", url: `https://github.com/${repo}/issues/17`, exactTitle: false },
    ]);
    expect(prepared.reviewUrl).not.toBeNull();
  });

  it("suppresses creation on an exact normalized open or closed match", async () => {
    const gh = vi.fn().mockResolvedValue(results([
      issue(17, "Report panel for mobile", "open"),
      issue(23, " REPORT  panel stalls! ", "closed"),
    ]));
    const prepared = await reviewAgencyReport(gh, draft);
    expect(prepared.reviewUrl).toBeNull();
    expect(prepared.matches[0]).toEqual({
      number: 23, title: "REPORT  panel stalls!", state: "closed",
      url: `https://github.com/${repo}/issues/23`, exactTitle: true,
    });
  });

  it.each([
    results([], 1, true),
    results([], 31),
    results([{ ...issue(3, "report panel stalls", "open"), html_url: "https://example.test/issues/3" }]),
    results([{ ...issue(3, "report panel stalls", "open"), pull_request: {} }]),
    results([issue(3, "test", "open"), issue(3, "test", "open")]),
    "not JSON",
  ])("stops when search is incomplete or malformed", async (response) => {
    const gh = vi.fn().mockResolvedValue(response);
    await expect(reviewAgencyReport(gh, draft)).rejects.toThrow(/Could not fully check/);
  });

  it("fails closed on GitHub outages or missing access without returning subprocess details", async () => {
    const gh = vi.fn().mockRejectedValue(new Error("private upstream diagnostic"));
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
    const gh = vi.fn().mockResolvedValue(results([]));
    await expect(reviewAgencyReport(gh, { ...draft, ...changes })).rejects.toThrow();
    expect(gh).not.toHaveBeenCalled();
  });
});

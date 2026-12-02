// This product intake prepares a review, not a write. The signed-in user
// makes the final posting decision on GitHub; agents get no submit method.
export const AGENCY_REPORT_REPOSITORY = "getwinharris/agency" as const;
const ISSUE_ROOT = `https://github.com/${AGENCY_REPORT_REPOSITORY}/issues/`;
const MAX_RESULTS = 30;
const MAX_REVIEW_URL = 6500;
const SEARCH_WORDS = /^[A-Za-z0-9]+(?: [A-Za-z0-9]+)*$/u;
const TITLE_CONTROLS = /[\p{Cc}\p{Cf}]/u;
const BODY_CONTROLS = /[^\P{Cc}\r\n\t]/u;
const FORMATTING_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/u;
// A conservative early block for obvious secrets. The preview still needs a
// real human privacy review: these checks cannot recognize all personal data.
const PRIVATE_MARKERS =
  /(?:\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:github_pat_|gh[pousr]_|AKIA[A-Z0-9]{16}\b|sk_(?:live|test)_|xox[baprs]-|bearer\s+[\w.-]{8,})|\b(?:password|passwd|token|api[ _-]?key|client[ _-]?secret)\s*[:=]\s*\S+)/iu;

export interface AgencyReportInput {
  kind: "bug" | "feature";
  title: string;
  details: string;
  searchTerms: string;
}

export interface AgencyReportMatch {
  number: number;
  title: string;
  state: "open" | "closed";
  url: string;
  exactTitle: boolean;
}

export interface AgencyReportReview {
  repository: typeof AGENCY_REPORT_REPOSITORY;
  title: string;
  body: string;
  reviewUrl: string | null;
  matches: AgencyReportMatch[];
}

type GhRead = (args: string[], timeoutMs: number) => Promise<string>;

function normalizeTitle(title: string): string {
  return title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, " ")
    .trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMatches(raw: string, title: string): AgencyReportMatch[] {
  const response: unknown = JSON.parse(raw);
  if (
    !isRecord(response) ||
    response.incomplete_results !== false ||
    !Array.isArray(response.items) ||
    response.items.length > MAX_RESULTS ||
    response.total_count !== response.items.length
  ) {
    throw new Error("Incomplete issue search");
  }
  const normalizedTitle = normalizeTitle(title);
  const seen = new Set<number>();
  return response.items
    .map((item: unknown): AgencyReportMatch => {
      if (
        !isRecord(item) ||
        "pull_request" in item ||
        typeof item.number !== "number" ||
        !Number.isSafeInteger(item.number) ||
        item.number < 1 ||
        seen.has(item.number) ||
        typeof item.title !== "string" ||
        !item.title.trim() ||
        (item.state !== "open" && item.state !== "closed") ||
        item.html_url !== ISSUE_ROOT + item.number
      ) {
        throw new Error("Unexpected issue search result");
      }
      seen.add(item.number);
      return {
        number: item.number,
        title: item.title.trim(),
        state: item.state,
        url: ISSUE_ROOT + item.number,
        exactTitle: normalizeTitle(item.title) === normalizedTitle,
      };
    })
    .sort((a, b) => Number(b.exactTitle) - Number(a.exactTitle));
}

export async function reviewAgencyReport(
  gh: GhRead,
  input: AgencyReportInput,
): Promise<AgencyReportReview> {
  const title = input.title.trim();
  const details = input.details.trim().replace(/\r\n?/gu, "\n");
  const searchTerms = input.searchTerms.trim().replace(/[ ]+/gu, " ");
  if (
    (input.kind !== "bug" && input.kind !== "feature") ||
    !title || title.length > 120 || !normalizeTitle(title) ||
    !details || details.length > 1500 ||
    TITLE_CONTROLS.test(title) || BODY_CONTROLS.test(details) ||
    FORMATTING_CONTROLS.test(details)
  ) {
    throw new Error("Use a short, plain-language title and a report of up to 1,500 characters.");
  }
  if (
    !SEARCH_WORDS.test(searchTerms) ||
    searchTerms.length > 80 ||
    searchTerms.split(" ").length > 7
  ) {
    throw new Error("Use only public search keywords: up to seven words of letters or numbers.");
  }
  if (PRIVATE_MARKERS.test(`${title}\n${details}\n${searchTerms}`)) {
    throw new Error("Remove possible credentials or personal information before preparing a public report.");
  }
  const terms = searchTerms.split(" ").map((word) => `"${word}"`).join(" ");
  const body = `${input.kind === "bug" ? "## Bug report" : "## Feature request"}\n\n${details}`;
  const link = new URL("new", ISSUE_ROOT);
  link.search = new URLSearchParams({ title, body }).toString();
  if (link.href.length > MAX_REVIEW_URL) {
    throw new Error("Shorten the report so it fits in the GitHub review link.");
  }

  let raw: string;
  try {
    // gh api defaults to POST when fields are supplied. Pin GET and github.com.
    raw = await gh([
      "api", "--hostname", "github.com", "--method", "GET", "search/issues",
      "-f", `q=repo:${AGENCY_REPORT_REPOSITORY} is:issue in:title ${terms}`,
      "-F", `per_page=${MAX_RESULTS}`,
    ], 10_000);
  } catch {
    throw new Error("Could not check Agency issues. Check that the GitHub CLI is signed in and retry.");
  }
  let matches: AgencyReportMatch[];
  try {
    matches = parseMatches(raw, title);
  } catch {
    throw new Error("Could not fully check Agency issues. Use more specific public keywords or retry.");
  }
  return {
    repository: AGENCY_REPORT_REPOSITORY,
    title,
    body,
    reviewUrl: matches.some((match) => match.exactTitle) ? null : link.href,
    matches,
  };
}

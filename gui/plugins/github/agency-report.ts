// This product intake prepares a review, not a write. The signed-in user
// makes the final posting decision on GitHub; agents get no submit method.
export const AGENCY_REPORT_REPOSITORY = "getwinharris/agency" as const;
const ISSUE_ROOT = `https://github.com/${AGENCY_REPORT_REPOSITORY}/issues/`;
const PULL_ROOT = `https://github.com/${AGENCY_REPORT_REPOSITORY}/pull/`;
const MAX_RESULTS = 30;
const REPO_PAGE_SIZE = 100;
const MAX_REPO_PAGES = 10;
const REQUEST_TIMEOUT_MS = 10_000;
const REVIEW_BUDGET_MS = 18_000;
const REPO_ISSUE_FIELDS =
  'map({number,title,state,html_url,isPullRequest:has("pull_request")})';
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

function readQueueRow(
  item: unknown,
  normalizedTitle: string,
  seen: Set<number>,
  isPullRequest: boolean,
): AgencyReportMatch {
  if (
    !isRecord(item) ||
    typeof item.number !== "number" ||
    !Number.isSafeInteger(item.number) ||
    item.number < 1 ||
    seen.has(item.number) ||
    typeof item.title !== "string" ||
    !item.title.trim() ||
    (item.state !== "open" && item.state !== "closed") ||
    item.html_url !== (isPullRequest ? PULL_ROOT : ISSUE_ROOT) + item.number
  ) {
    throw new Error("Unexpected issue row");
  }
  seen.add(item.number);
  return {
    number: item.number,
    title: item.title.trim(),
    state: item.state,
    url: item.html_url,
    exactTitle: normalizeTitle(item.title) === normalizedTitle,
  };
}

function parseMatches(
  raw: string,
  normalizedTitle: string,
): AgencyReportMatch[] {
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
  const seen = new Set<number>();
  return response.items.map((item: unknown) => {
    if (!isRecord(item) || "pull_request" in item) {
      throw new Error("Unexpected issue search row");
    }
    return readQueueRow(item, normalizedTitle, seen, false);
  });
}

class IncompleteIssueInventory extends Error {}

async function findExactTitleMatches(
  get: (args: string[]) => Promise<string>,
  normalizedTitle: string,
): Promise<AgencyReportMatch[]> {
  const exact: AgencyReportMatch[] = [];
  const seen = new Set<number>();
  for (let page = 1; page <= MAX_REPO_PAGES; page += 1) {
    // The repo list is independent of GitHub Search indexing and the user's
    // keywords. Use the server's stable created order, and discard issue bodies.
    const raw = await get([
      `repos/${AGENCY_REPORT_REPOSITORY}/issues`,
      "-f",
      "state=all",
      "-f",
      "sort=created",
      "-f",
      "direction=asc",
      "-F",
      `per_page=${REPO_PAGE_SIZE}`,
      "-F",
      `page=${page}`,
      "--jq",
      REPO_ISSUE_FIELDS,
    ]);
    try {
      const entries: unknown = JSON.parse(raw);
      if (!Array.isArray(entries) || entries.length > REPO_PAGE_SIZE) {
        throw new Error("Unexpected issue page");
      }
      for (const entry of entries as unknown[]) {
        if (!isRecord(entry) || typeof entry.isPullRequest !== "boolean") {
          throw new Error("Unexpected issue type");
        }
        const match = readQueueRow(
          entry,
          normalizedTitle,
          seen,
          entry.isPullRequest,
        );
        if (!entry.isPullRequest && match.exactTitle) exact.push(match);
      }
      if (entries.length < REPO_PAGE_SIZE) return exact;
    } catch {
      throw new IncompleteIssueInventory();
    }
  }
  throw new IncompleteIssueInventory();
}

export async function reviewAgencyReport(
  gh: GhRead,
  input: AgencyReportInput,
): Promise<AgencyReportReview> {
  const title = input.title.trim();
  const normalizedTitle = normalizeTitle(title);
  const details = input.details.trim().replace(/\r\n?/gu, "\n");
  const searchTerms = input.searchTerms.trim().replace(/[ ]+/gu, " ");
  if (
    (input.kind !== "bug" && input.kind !== "feature") ||
    !title ||
    title.length > 120 ||
    !normalizedTitle ||
    !details ||
    details.length > 1500 ||
    TITLE_CONTROLS.test(title) ||
    BODY_CONTROLS.test(details) ||
    FORMATTING_CONTROLS.test(details)
  ) {
    throw new Error(
      "Use a short, plain-language title and a report of up to 1,500 characters.",
    );
  }
  if (
    !SEARCH_WORDS.test(searchTerms) ||
    searchTerms.length > 80 ||
    searchTerms.split(" ").length > 7
  ) {
    throw new Error(
      "Use only public search keywords: up to seven words of letters or numbers.",
    );
  }
  if (PRIVATE_MARKERS.test(`${title}\n${details}\n${searchTerms}`)) {
    throw new Error(
      "Remove possible credentials or personal information before preparing a public report.",
    );
  }
  const terms = searchTerms
    .split(" ")
    .map((word) => `"${word}"`)
    .join(" ");
  const body = `${input.kind === "bug" ? "## Bug report" : "## Feature request"}\n\n${details}`;
  const link = new URL("new", ISSUE_ROOT);
  link.search = new URLSearchParams({ title, body }).toString();
  if (link.href.length > MAX_REVIEW_URL) {
    throw new Error("Shorten the report so it fits in the GitHub review link.");
  }

  const deadline = performance.now() + REVIEW_BUDGET_MS;
  async function get(args: string[]): Promise<string> {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw new Error("Issue review timed out");
    // gh api defaults to POST when fields are supplied. Pin GET and github.com.
    return await gh(
      ["api", "--hostname", "github.com", "--method", "GET", ...args],
      Math.min(REQUEST_TIMEOUT_MS, remaining),
    );
  }
  let exact: AgencyReportMatch[];
  let raw: string;
  try {
    exact = await findExactTitleMatches(get, normalizedTitle);
    raw = await get([
      "search/issues",
      "-f",
      `q=repo:${AGENCY_REPORT_REPOSITORY} is:issue in:title ${terms}`,
      "-F",
      `per_page=${MAX_RESULTS}`,
    ]);
  } catch (error) {
    if (error instanceof IncompleteIssueInventory) {
      throw new Error(
        "Could not fully check Agency issue titles. Retry before opening a new report.",
      );
    }
    throw new Error(
      "Could not check Agency issues. Check that the GitHub CLI is signed in and retry.",
    );
  }
  let related: AgencyReportMatch[];
  try {
    related = parseMatches(raw, normalizedTitle);
  } catch {
    throw new Error(
      "Could not fully check Agency issues. Use more specific public keywords or retry.",
    );
  }
  const byNumber = new Map(exact.map((match) => [match.number, match]));
  for (const match of related) {
    if (!byNumber.has(match.number)) byNumber.set(match.number, match);
  }
  const matches = Array.from(byNumber.values()).sort(
    (a, b) => Number(b.exactTitle) - Number(a.exactTitle),
  );
  return {
    repository: AGENCY_REPORT_REPOSITORY,
    title,
    body,
    reviewUrl: matches.some((match) => match.exactTitle) ? null : link.href,
    matches,
  };
}

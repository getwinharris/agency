// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudEnvironment } from "@cloudroom/sdk/browser";
import { CloudEnvironmentSettingsSection } from "./CloudEnvironmentSettingsSection";

const mocks = vi.hoisted(() => {
  const cloudroom = {
    environment: vi.fn(),
    updateEnvironment: vi.fn(),
    status: vi.fn(),
    githubAuth: vi.fn(),
    githubAccount: vi.fn(),
    gitlabConnection: vi.fn(),
    cloudSkills: vi.fn(),
    macMcpServers: vi.fn(),
    setCloudMcp: vi.fn(),
    macVariables: vi.fn(),
    importMacVariables: vi.fn(),
    macClis: vi.fn(),
  };
  return { connection: vi.fn(), cloudroom };
});
vi.mock("@/lib/app-surface", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/app-surface")>()),
  fetchWithAppSurface: mocks.connection,
}));
vi.mock("@/lib/sdk", () => ({ sdk: { cloudroom: mocks.cloudroom } }));
vi.mock("@/hooks/useHostDaemon", () => ({
  useThisComputer: () => "this computer",
}));
vi.mock("@/hooks/queries/plugin-settings-queries", () => ({
  usePluginList: () => ({ data: undefined }),
}));

const accountA = { id: "8aab32bf-b697-47e0-b7d3-9868c039930a" };
const accountB = { id: "1af80e45-03f1-45fd-9a81-f40b0e7a24d0" };
const revisionA = "a".repeat(64);
const revisionB = "b".repeat(64);
const disconnected = {
  account: null,
  error: "Sign in to use it",
  model: null,
  projectId: null,
  ready: false,
  repository: null,
  selfHosted: false,
  signedOut: true,
};
const privateReady = {
  ...disconnected,
  ready: true,
  selfHosted: true,
  error: null,
};
const vendor = (account = accountA) => ({
  ...disconnected,
  account,
  environmentRevision: account.id === accountA.id ? revisionA : revisionB,
  error: null,
  ready: true,
  signedOut: false,
});
const environment: CloudEnvironment = {
  variables: [],
  repos: [],
  setup: "# safe fixture",
  mcp: [],
  repoSync: [],
};
function response(value: unknown) {
  return new Response(JSON.stringify(value));
}
function buildClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
}
function show(client = buildClient()) {
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <CloudEnvironmentSettingsSection />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return client;
}
function requestsStayedLocal() {
  expect(
    mocks.connection.mock.calls.every(([url]) => url === "/api/v1/cloudroom"),
  ).toBe(true);
  for (const request of Object.values(mocks.cloudroom))
    expect(request).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.cloudroom.environment.mockResolvedValue(environment);
  mocks.cloudroom.updateEnvironment.mockResolvedValue(environment);
  mocks.cloudroom.status.mockResolvedValue({
    account: accountA,
    ready: true,
    copyLogins: false,
  });
  mocks.cloudroom.githubAuth.mockResolvedValue({ state: "disconnected" });
  mocks.cloudroom.gitlabConnection.mockResolvedValue({ available: false });
  mocks.cloudroom.cloudSkills.mockResolvedValue({ skills: [] });
  mocks.cloudroom.macMcpServers.mockResolvedValue({ servers: [] });
  mocks.cloudroom.macVariables.mockResolvedValue({ names: [] });
  mocks.cloudroom.macClis.mockResolvedValue({ clis: [] });
});
afterEach(cleanup);

it("shows the first-party availability but makes no upstream request while connection is loading", async () => {
  mocks.connection.mockReturnValue(new Promise(() => {}));
  show();

  await waitFor(() => expect(mocks.connection).toHaveBeenCalledOnce());
  expect(
    screen.getByRole("heading", { name: "bapX Agent Cloud" }),
  ).toBeTruthy();
  expect(screen.getByText("Coming soon")).toBeTruthy();
  expect(screen.getByText("Checking Private Core readiness…")).toBeTruthy();
  expect(screen.queryByText(/subscribe|upgrade|checkout|buy now/i)).toBeNull();
  requestsStayedLocal();
});

it.each([
  ["signed out", disconnected, "Not connected"],
  ["private ready", privateReady, "Ready"],
  [
    "private unavailable",
    { ...privateReady, ready: false, error: "offline" },
    "Unavailable",
  ],
  ["unknown identity", { ...vendor(), account: undefined }, "Not connected"],
  ["malformed identity", vendor({ id: "not-an-account" }), "Not connected"],
  [
    "contradictory signed-out account",
    { ...vendor(), signedOut: true },
    "Not connected",
  ],
  [
    "unavailable upstream connection",
    { ...vendor(), ready: false, error: "unavailable" },
    "Not connected",
  ],
  [
    "private status with an account",
    { ...privateReady, account: accountA },
    "Ready",
  ],
])(
  "does not mount any upstream controls: %s",
  async (_state, snapshot, privateStatus) => {
    mocks.connection.mockResolvedValue(response(snapshot));
    show();

    await screen.findByText(privateStatus);
    expect(
      screen.queryByRole("heading", { name: "Cloudroom account environment" }),
    ).toBeNull();
    requestsStayedLocal();
  },
);

it("does not treat a status error or cached last account as authorization", async () => {
  const client = buildClient();
  client.setQueryData(["cloudroom-connection"], vendor());
  mocks.connection.mockRejectedValue(new Error("Local status unavailable"));
  show(client);

  await screen.findByText("Could not verify the connection.");
  expect(
    screen.queryByRole("heading", { name: "Cloudroom account environment" }),
  ).toBeNull();
  requestsStayedLocal();
});

it("separates established vendor controls and saves only there", async () => {
  // Sandbox-only accounts are verified by the existing status route without
  // the selfHosted and signedOut fields from the private-Core branch.
  mocks.connection.mockImplementation(async () =>
    response({ ...vendor(), selfHosted: undefined, signedOut: undefined }),
  );
  show();

  expect(
    await screen.findByRole("heading", {
      name: "Cloudroom account environment",
    }),
  ).toBeTruthy();
  expect(screen.getByText("Coming soon")).toBeTruthy();
  expect(
    screen.queryByText(/already installed|subscribe|upgrade|checkout/i),
  ).toBeNull();
  expect(mocks.cloudroom.environment).toHaveBeenCalledWith(expect.any(AbortSignal), revisionA);
  const script = await screen.findByLabelText("Setup script");
  fireEvent.change(script, { target: { value: "# updated fixture" } });
  fireEvent.click(screen.getByRole("button", { name: "Save script" }));
  await waitFor(() =>
    expect(mocks.cloudroom.updateEnvironment).toHaveBeenCalledWith({
      action: "setup",
      setup: "# updated fixture",
    }, revisionA),
  );
});

it("does not render the old environment when the verified account changes or signs out", async () => {
  const client = buildClient();
  let snapshot: ReturnType<typeof vendor> | typeof disconnected = vendor();
  mocks.connection.mockImplementation(async () => response(snapshot));
  mocks.cloudroom.environment
    .mockResolvedValueOnce(environment)
    .mockReturnValue(new Promise(() => {}));
  show(client);
  expect(await screen.findByDisplayValue("# safe fixture")).toBeTruthy();

  snapshot = vendor(accountB);
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["cloudroom-connection"] });
  });
  await screen.findByText("Loading your Cloudroom account environment…");
  expect(screen.queryByDisplayValue("# safe fixture")).toBeNull();

  snapshot = disconnected;
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["cloudroom-connection"] });
  });
  await waitFor(() =>
    expect(
      screen.queryByRole("heading", { name: "Cloudroom account environment" }),
    ).toBeNull(),
  );
  expect(screen.queryByDisplayValue("# safe fixture")).toBeNull();
});

it("does not accept a non-success HTTP response as account verification", async () => {
  mocks.connection.mockResolvedValue(
    new Response(JSON.stringify(vendor()), { status: 503 }),
  );
  show();

  await screen.findByText("Could not verify the connection.");
  expect(
    screen.queryByRole("heading", { name: "Cloudroom account environment" }),
  ).toBeNull();
  requestsStayedLocal();
});

it("removes vendor controls if refreshing a previously validated account fails", async () => {
  const client = buildClient();
  mocks.connection.mockImplementation(async () => response(vendor()));
  show(client);
  expect(await screen.findByDisplayValue("# safe fixture")).toBeTruthy();

  mocks.connection.mockRejectedValue(new Error("Local status unavailable"));
  await act(async () => {
    await client.invalidateQueries({ queryKey: ["cloudroom-connection"] });
  });
  await screen.findByText("Could not verify the connection.");
  expect(
    screen.queryByRole("heading", { name: "Cloudroom account environment" }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "Save script" })).toBeNull();
});

it("does not open account settings without a current session revision", async () => {
  mocks.connection.mockImplementation(async () =>
    response({ ...vendor(), environmentRevision: null }),
  );
  show();
  await screen.findByText("Separate upstream service. Its settings are available only with a verified Cloudroom account connection.");
  requestsStayedLocal();
});


it("imports an offered local variable using the displayed account revision", async () => {
  mocks.connection.mockImplementation(async () => response(vendor()));
  mocks.cloudroom.macVariables.mockResolvedValue({ names: ["BAPX_QA_FIXTURE"] });
  mocks.cloudroom.importMacVariables.mockResolvedValue(environment);
  show();
  const imports = await screen.findAllByRole("button", { name: /^Import$/ });
  fireEvent.click(imports[0]!);
  await waitFor(() => expect(mocks.cloudroom.importMacVariables).toHaveBeenCalledWith(["BAPX_QA_FIXTURE"], revisionA));
});


it("preserves the last confirmed MCP selection after a busy write and allows a retry", async () => {
  mocks.connection.mockImplementation(async () => response(vendor()));
  mocks.cloudroom.environment.mockResolvedValue({ ...environment, mcp: ["fixture-server"] });
  mocks.cloudroom.macMcpServers.mockResolvedValue({ servers: [{ name: "fixture-server", macOnly: false }] });
  mocks.cloudroom.setCloudMcp
    .mockRejectedValueOnce(new Error("MCP settings are busy. Try again."))
    .mockResolvedValueOnce(environment);
  show();
  const button = await screen.findByRole("button", { name: "fixture-server" });
  expect(button.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(button);
  await screen.findByText("MCP settings are busy. Try again.");
  expect(mocks.cloudroom.setCloudMcp).toHaveBeenCalledWith({ names: ["fixture-server"], cloud: false }, revisionA);
  expect(button.getAttribute("aria-pressed")).toBe("true");
  expect((button as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(button);
  await waitFor(() => expect(button.getAttribute("aria-pressed")).toBe("false"));
  expect(mocks.cloudroom.setCloudMcp).toHaveBeenCalledTimes(2);
});

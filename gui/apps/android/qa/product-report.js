// CI only: use the actual GitHub panel + report reviewer in the Android browser.
// Only the plugin host and its public GitHub read are fixtures. No external calls.
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { fireEvent, waitFor } from "@testing-library/react";
import { reviewAgencyReport } from "../../../plugins/github/agency-report.ts";

const route = "/plugins/github/github/product-report";
const repo = "https://github.com/getwinharris/agency/issues/";
const check = (ok, message) => { if (!ok) throw new Error(message); };
const notify = async (state) => {
  const res = await fetch("/qa-state/" + state, { method: "POST" });
  if (!res.ok) throw new Error("Local state recording failed");
};
async function main() {
  check(location.pathname === route, "Wrong fixture route");
  const app = await loadPluginApp(() => import("../../../plugins/github/app.tsx"));
  const panel = app.navPanels.find((p) => p.path === "github");
  check(panel, "GitHub panel not registered");
  const userWait = { timeout: 90000 };
  for (const kind of ["bug", "feature"]) {
    const title = kind === "bug" ? "Android example defect" : "Android example request";
    const details = "Disposable report text for Android QA.";
    const terms = "android sample";
    const slot = renderSlot(panel, { subPath: "product-report" }, {
      rpc: {
        status: () => ({ ghOk: true, ghState: "ready", ghError: null, repos: [], lastSyncedAt: null }),
        reviewAgencyReport: (input) => reviewAgencyReport(async (args) => {
          check(args[0] === "api" && args[args.indexOf("--method") + 1] === "GET" &&
            args[args.indexOf("--hostname") + 1] === "github.com", "Not a GitHub read");
          if (args.includes("repos/getwinharris/agency/issues") && args.includes("state=all") && args.includes("page=1")) {
            const items = kind === "bug" ? [{ number: 7, title, state: "open", html_url: repo + "7", isPullRequest: false }] : [];
            return JSON.stringify(items);
          }
          check(args.includes("search/issues") && args.includes('q=repo:getwinharris/agency is:issue in:title "android" "sample"'), "Unexpected issue query");
          // The bug is deliberately absent from keyword search.
          return JSON.stringify({ incomplete_results: false, total_count: 0, items: [] });
        }, input),
      },
    });
    try {
      const draft = { name: "Open reviewed draft on GitHub" };
      fireEvent.change(slot.getByLabelText("Report type"), { target: { value: kind } });
      fireEvent.change(slot.getByLabelText("Title"), { target: { value: title } });
      fireEvent.change(slot.getByLabelText(kind === "bug" ? "Steps, actual result, expected result, and version" : "What you need and why"), { target: { value: details } });
      fireEvent.change(slot.getByLabelText("Public keywords to find related issues"), { target: { value: terms } });
      check(!slot.queryByRole("link", draft), "Premature draft");
      slot.getByRole("button", { name: "Search and review" }).scrollIntoView({ block: "center" });
      await notify(kind + "-ready");
      // ADB taps the real button. Do not click any outbound link.
      await slot.findByText("Review what will be public", {}, userWait);
      if (kind === "bug") {
        check(slot.getByRole("link", { name: "#7 Android example defect (open)" }).href === repo + "7", "Wrong duplicate");
        check(!slot.queryByRole("link", draft), "Duplicate offered a new draft");
      } else {
        const url = new URL(slot.getByRole("link", draft).href);
        check(url.origin + url.pathname === repo + "new" && url.searchParams.get("title") === title &&
          url.searchParams.get("body") === "## Feature request\n\n" + details, "Wrong reviewed draft");
        fireEvent.change(slot.getByLabelText("Title"), { target: { value: "Revised" } });
        await waitFor(() => check(!slot.queryByRole("link", draft), "Stale draft"));
      }
      check(slot.rpcCalls.map((c) => c.method).join() === "status,reviewAgencyReport", "Unexpected RPC");
      await notify(kind + "-passed");
    } finally { slot.lifecycle.unmount(); }
  }
  document.body.textContent = "Android product report QA passed";
}
main().catch(async (error) => {
  document.body.textContent = "Android reporting QA failed: " + error.message;
  await notify("failed");
});

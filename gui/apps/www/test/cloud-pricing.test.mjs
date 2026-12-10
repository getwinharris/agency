import assert from "node:assert/strict";
import test from "node:test";
import { publicPages } from "../src/pages.ts";

test("planned Cloud cards publish monthly allowances and separate mailbox storage", () => {
  const pricing = publicPages()["pricing/index.html"];
  const cards = [...pricing.matchAll(/<article class="download-card">([\s\S]*?)<\/article>/g)].map(match => match[1]);
  assert.equal(cards.length, 4);
  for (const [name, price, limits, storage, mail] of [
    ["Smart", "500", "1 website · 3 people", "5 GB shared workspace", "1 mailbox with 1 GB"],
    ["Pro", "2,000", "10 websites · 5 people", "25 GB shared workspace, including 5 GB bonus", "Included mailbox allowance pending"],
    ["Max", "5,000", "25 websites · 10 people", "62.5 GB shared workspace, including a 25% bonus", "5 mailboxes with 1 GB each"],
  ]) {
    const card = cards.find(value => value.includes("<h2>" + name + "</h2>"));
    for (const term of ["Coming soon", "₹" + price + "/month", limits, storage, mail]) assert.ok(card?.includes(term), name + " " + term);
  }
  assert.match(pricing, /project and website files, media uploads, and saved exports/);
  assert.match(pricing, /Rendering charges, where applicable, are separate/);
  assert.match(pricing, /₹100\/month per GB/);
  assert.match(pricing, /Each additional mailbox costs ₹100\/month/);
  assert.doesNotMatch(pricing, /billed yearly|annual billing|₹21,600|₹43,200/i);
});

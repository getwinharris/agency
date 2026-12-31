// Focused paid-plan public-page verification. No account creation or login.
// Shares the runner-installed, unprivileged ChromeDriver harness.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromeDriver, childDone, until } from "./chromedriver-runner.mjs";

const apex = "https://bapx.in";
const date = "5 February 2027 (IST)";
const prices = ["₹500/month", "₹2,000/month", "₹5,000/month"];
const names = ["Smart", "Pro", "Max"];
const expected = [
  ["1 website · 3 people", "5 GB shared workspace", "1 mailbox with 1 GB"],
  ["10 websites · 5 people", "25 GB shared workspace, including 5 GB bonus", "Included mailbox allowance pending"],
  ["25 websites · 10 people", "62.5 GB shared workspace, including a 25% bonus", "5 mailboxes with 1 GB each"],
];
const textPattern = /\bbapX Free\b|\bFree Local\b|\bFree Solo\b|solo, local only|₹0(?:\s|$)/i;

export async function verifyPricingBrowser({ stage, port, certificateKey, proof, revision, hosts, signal }) {
  if (process.getuid?.() !== 0) throw new Error("Use root-owned disposable staging fixture");
  const user = process.env.SUDO_USER, uid = Number(process.env.SUDO_UID), gid = Number(process.env.SUDO_GID);
  if (!user || user === "root" || !Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(gid) || gid <= 0) {
    throw new Error("Use sudo from an unprivileged runner");
  }
  if (Number(execFileSync("/usr/bin/id", ["-u", user], { encoding: "utf8" }).trim()) !== uid ||
      Number(execFileSync("/usr/bin/id", ["-g", user], { encoding: "utf8" }).trim()) !== gid) {
    throw new Error("Browser runner identity mismatch");
  }
  const chrome = process.env.BAPX_ADMIN_QA_CHROME, driver = process.env.BAPX_ADMIN_QA_CHROMEDRIVER;
  if (!chrome?.startsWith("/") || !driver?.startsWith("/")) throw new Error("Use installed absolute runner binary paths");
  const routes = hosts.map(host => "MAP " + host + " 127.0.0.1:" + port);
  routes.push("MAP * ~NOTFOUND");

  for (const [width, height] of [[1440, 1000], [390, 844]]) {
    const profile = join(stage, "pricing-chrome-" + width);
    const started = await chromeDriver({ stage, profile, driver, user, uid, gid, signal });
    let session;
    async function call(method, path, body, scoped = true) {
      const prefix = scoped ? "/session/" + session : "";
      const response = await fetch("http://127.0.0.1:" + started.port + prefix + path, {
        method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      });
      const payload = await response.json();
      if (!response.ok || payload.value?.error) throw new Error("ChromeDriver failed " + method + " " + path + " (HTTP " + response.status + ")");
      return payload.value;
    }
    async function js(script, ...args) { return call("POST", "/execute/sync", { script, args }); }
    async function get(path) {
      const result = await call("POST", "/execute/async", { script: `
        const [path,done]=arguments;
        fetch(path,{cache:"no-store",redirect:"error"}).then(async r=>done({
          status:r.status,body:await r.json(),proof:r.headers.get("x-bapx-admin-staging"),origin:location.origin
        })).catch(()=>done({status:0}));
      `, args: [path] });
      assert.equal(result.status, 200, path);
      assert.equal(result.proof, proof, "staging proof for " + path);
      assert.equal(result.origin, apex);
      return result.body;
    }
    async function goto(path) {
      await call("POST", "/url", {url: apex + path});
      const route = await js("return {origin:location.origin,path:location.pathname,width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth-innerWidth}");
      assert.equal(route.origin, apex);
      assert.equal(route.path, path);
      assert.deepEqual([route.width, route.height], [width, height]);
      assert.ok(route.overflow <= 1, "horizontal overflow at " + path + ": " + route.overflow);
    }

    try {
      const created = await call("POST", "/session", {capabilities:{alwaysMatch:{
        browserName:"chrome",pageLoadStrategy:"normal",
        "goog:chromeOptions":{binary:chrome,args:[
          "--headless=new","--disable-background-networking","--disable-component-update","--disable-sync",
          "--no-first-run","--no-default-browser-check","--no-proxy-server","--disable-dev-shm-usage",
          "--user-data-dir="+join(profile,"browser"),"--host-resolver-rules="+routes.join(", "),
          "--ignore-certificate-errors-spki-list="+certificateKey,
        ]},
      }}},false);
      session = created.sessionId;
      if (!session) throw new Error("ChromeDriver did not create a disposable session");
      await call("POST", "/timeouts", {implicit:0,pageLoad:15_000,script:15_000});
      await call("POST", "/goog/cdp/execute", {cmd:"Emulation.setDeviceMetricsOverride",params:{width,height,deviceScaleFactor:1,mobile:false}});
      await call("POST", "/url", {url: apex + "/healthz"});
      assert.equal((await get("/healthz")).revision, revision);

      await goto("/");
      const home = await js(`
        const row=document.querySelector('[data-price-route="all"]');
        return { notice: document.querySelector('.launch-notice')?.textContent,
          rowVisible: row?.checkVisibility(), body:document.body.innerText,
          plans:Array.from(row?.children??[]).filter(x=>x.tagName==="DIV").map(x=>({
            name:x.querySelector("strong")?.textContent, text:x.textContent, visible:x.checkVisibility()
          })) };
      `);
      assert.ok(home.notice?.includes(date));
      assert.equal(home.rowVisible, true);
      assert.deepEqual(home.plans.map(x=>x.name), names.map(x=>"bapX "+x));
      for (const [i, card] of home.plans.entries()) {
        assert.ok(card.visible);
        assert.ok(card.text.includes(prices[i]));
      }
      assert.match(home.plans[0].text,/1 site, 3 people, 5 GB/);
      assert.match(home.plans[0].text,/1 planned 1 GB business mailbox/);
      assert.match(home.plans[1].text,/10 sites, 5 people and 25 GB/);
      assert.match(home.plans[1].text,/mailbox allowance pending/i);
      assert.match(home.plans[2].text,/25 sites, 10 people, 62.5 GB/);
      assert.match(home.plans[2].text,/5 planned 1 GB business mailboxes/);
      assert.doesNotMatch(home.body,textPattern);
      assert.match(home.body,/paid checkout is not open/i);

      await goto("/pricing/");
      const pricing = await js(`
        const cards=[...document.querySelectorAll('[aria-label="bapX plans"] .download-card')];
        return { meta:document.querySelector('meta[name="description"]')?.content,
          body:document.body.innerText, intro:document.querySelector('.download-intro')?.innerText,
          cards:cards.map(x=>({name:x.querySelector('h2')?.textContent,text:x.innerText,
            x:Math.round(x.getBoundingClientRect().x), y:Math.round(x.getBoundingClientRect().y), visible:x.checkVisibility()})),
          checkoutActions:[...document.querySelectorAll('main a[href], main form[action]')].map(x=>x.getAttribute('href')??x.getAttribute('action')).filter(x=>/(?:checkout|stripe|subscribe|payment)/i.test(x))
        };
      `);
      assert.deepEqual(pricing.cards.map(x=>x.name), names);
      assert.match(pricing.intro,new RegExp(date.replace(/[()]/g,"\\$&")));
      assert.match(pricing.intro,/checkout is closed/i);
      assert.doesNotMatch(pricing.meta??"",textPattern);
      assert.doesNotMatch(pricing.body,textPattern);
      for (const [i, card] of pricing.cards.entries()) {
        assert.ok(card.visible);
        assert.ok(card.text.includes(prices[i]));
        assert.match(card.text,/Coming soon/i);
        for (const allowance of expected[i]) assert.ok(card.text.includes(allowance), names[i]+" missing "+allowance);
      }
      assert.equal(new Set(pricing.cards.map(x=>x.x)).size,width===390?1:3,"responsive pricing columns");
      if(width===390) assert.ok(pricing.cards[0].y<pricing.cards[1].y&&pricing.cards[1].y<pricing.cards[2].y);
      assert.deepEqual(pricing.checkoutActions,[]);
      assert.match(pricing.body,/Additional shared workspace storage costs ₹100\/month per GB/);
      assert.match(pricing.body,/Each additional mailbox costs ₹100\/month/);
      assert.match(pricing.body,/separate 1 GB of mail storage/);
      assert.match(pricing.body,/paid checkout is not open/i);

      await goto("/signup/");
      await until(()=>js("return document.querySelector('#account-status')?.textContent.includes('requires an invitation')"),"signup gate");
      assert.equal((await get("/api/auth/signup/availability")).emailCodeSignup,false);
      const signup = await js(`
        const ids=["account-form","open-signup-request","open-signup-finish"];
        return { notice:document.querySelector(".launch-notice")?.textContent,
          allText:document.querySelector("main").textContent,
          status:document.querySelector("#account-status")?.textContent,
          forms:ids.map(id=>({hidden:document.getElementById(id)?.hidden,disabled:document.querySelector("#"+id+" button[type=submit]")?.disabled})),
          signIn:document.querySelector('header a[href="/sign-in/"]')?.textContent };
      `);
      assert.ok(signup.notice?.includes(date));
      assert.match(signup.status,/requires an invitation/i);
      assert.match(signup.allText,/Creating an account does not include hosting or start billing/i);
      assert.doesNotMatch(signup.allText,/create (?:a )?free(?: bapX)? account|free is for local desktop use only/i);
      assert.deepEqual(signup.forms,[{hidden:true,disabled:true},{hidden:true,disabled:true},{hidden:true,disabled:true}]);
      assert.equal(signup.signIn,"Sign in");

      await goto("/sign-in/");
      await until(()=>js("return document.querySelector('#account-form')?.checkVisibility()&&!document.querySelector('#account-form button').disabled"),"ordinary sign-in available");
      const signIn = await js(`
        return { action:document.querySelector("#account-form")?.getAttribute("action"),
          identifier:document.querySelector("#identifier")?.getAttribute("autocomplete"),
          password:document.querySelector("#password")?.type,
          button:document.querySelector("#account-form button")?.textContent,
          signup:document.querySelector('header a[href="/signup/"]')?.textContent };
      `);
      assert.deepEqual(signIn,{action:"/api/auth/sign-in",identifier:"username",password:"password",button:"Sign in",signup:"Create account"});
      console.log("Disposable paid-only browser PASS "+width+"x"+height+" revision "+revision);
    } finally {
      if(session) await call("DELETE","",undefined).catch(()=>{});
      started.child.kill("SIGTERM");
      await Promise.race([childDone(started.child),delay(2000)]);
      started.child.kill("SIGKILL");
    }
  }
}

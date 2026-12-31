import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { request } from "node:http";
import { promisify } from "node:util";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createCallerProofFetch } from "../../../packages/config/src/caller-proof.ts";

const exec = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "bapx-operator-publication-"));
const [coreArg, packageArg] = process.argv.slice(2);
assert.ok(coreArg && packageArg);
const core = resolve(coreArg), pkg = resolve(packageArg);
const home = join(root, "home"), data = join(root, "appdata"), web = join(root, "web"),
  webdata = join(root, "webdata"), releases = join(root, "releases"), snapshot = join(root, "snapshot");
const appPort = 49181, webPort = 49182, daemonPort = 49183;
const appUrl = `http://127.0.0.1:${appPort}`, mcpUrl = `http://127.0.0.1:${webPort}/mcp`;
const cli = join(pkg, "host-daemon", "dist", "bapx-cli");
const a = ["pilot-a","account-a","business-a","project-a"];
const b = ["pilot-b","account-b","business-b","project-b"];
let coreProcess, appProcess, appTail = "";
const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home,".config"), XDG_CACHE_HOME: join(home,".cache"), BB_TELEMETRY:"false", CLOUDROOM_TELEMETRY:"false", DO_NOT_TRACK:"1", NODE_ENV:"production", BB_DATA_DIR: data, ROOM_DATA_DIR: data, BB_SERVER_URL:appUrl, ROOM_SERVER_URL:appUrl, BB_SERVER_PORT:String(appPort), BB_HOST_DAEMON_PORT:String(daemonPort), ROOM_HOST_DAEMON_PORT:String(daemonPort), BB_SERVER_BIND_HOST:"127.0.0.1", CLOUDROOM_WEBSITE_URL:"http://127.0.0.1:1", BB_MARKETPLACE_URL:"http://127.0.0.1:1" };
const coreEnv = { PATH:process.env.PATH, HOME:home, BAPX_WEB_LISTEN:`127.0.0.1:${webPort}`, BAPX_WEB_ROOT:web, BAPX_WEB_DATA:webdata, BAPX_SITE_RELEASE_ROOT:releases };
const secureFetch = createCallerProofFetch(fetch);
const grantIds = [];
const tokens = [];

async function run(file,args,vars) {
  try {
    const {stdout,stderr}=await exec(file,args,{env:vars,cwd:home,timeout:30_000,maxBuffer:1024*1024});
    return {code:0,stdout,stderr};
  } catch(error) {
    return {code:typeof error.code==="number"?error.code:99,stdout:error.stdout??"",stderr:error.stderr??""};
  }
}
function assertNoToken(text) {
  for(const token of tokens) assert.ok(!text.includes(token),"operator bearer was exposed");
  assert.ok(!/bapx_mcp_[0-9a-f]{64}/u.test(text),"bearer-shaped value was exposed");
}
async function coreCmd(args){
  return run(core,args,coreEnv);
}
async function issue(scope){
  const result=await coreCmd(["site-connector","issue","hosting-cli-fixture",...scope]);
  assert.equal(result.code,0,"operator issue failed");
  const grant=JSON.parse(result.stdout);
  assert.match(grant.accessToken,/^bapx_mcp_[0-9a-f]{64}$/u);
  assert.match(grant.connectionId,/^[0-9a-f]{64}$/u);
  tokens.push(grant.accessToken); grantIds.push(grant.connectionId);
  return grant;
}
async function release(scope,text){
  await writeFile(join(snapshot,"index.html"),text);
  const result=await coreCmd(["publish-site","release",snapshot,releases,...scope]);
  assert.equal(result.code,0,"selected release failed");
  const revision=result.stdout.trim().split(/\s+/u).at(-1);
  assert.match(revision,/^[a-f0-9]{32}$/u);
  return revision;
}
async function waitFor(url,predicate,child){
  let lastStatus = "no response";
  for(let attempt=0;attempt<120;attempt++){
    if(child.exitCode!==null)throw Error(`fixture service exited (${child.exitCode}) before ${url}`);
    try {const response=await fetch(url,{signal:AbortSignal.timeout(500)});lastStatus=response.status;if(await predicate(response))return;} catch{}
    await delay(500);
  }
  throw Error(`fixture service not ready ${url}; last status ${lastStatus}`);
}
async function cliCall(args,extra={}){
  const result=await run(cli,args,{...env,...extra});
  assertNoToken(result.stdout+result.stderr);
  return result;
}
async function publication(expectedCode,extra={}){
  const response=await cliCall(["hosting","publication","--json"],extra);
  assert.equal(response.code,expectedCode,"installed hosting publication returned unexpected exit");
  return JSON.parse(response.stdout);
}
async function secret(token){
  // The existing local caller proof and plugin settings API store the bearer
  // as a secret file. No bearer is sent in process argv or printed.
  const res=await secureFetch(appUrl+"/api/v1/plugins/hosting/settings",{
    method:"PUT",headers:{"content-type":"application/json"},
    body:JSON.stringify({values:{operatorPublicationToken:token}}),
  });
  assert.equal(res.status,200);
  assertNoToken(await res.text());
  const redacted=await secureFetch(appUrl+"/api/v1/plugins/hosting/settings");
  assert.equal(redacted.status,200);
  const view=await redacted.text();assertNoToken(view);
  const info=JSON.parse(view);
  assert.equal(info.values.operatorPublicationToken.set,token!==null);
  if(token!==null){
    const file=join(data,"plugins","hosting","secrets","operatorPublicationToken");
    assert.equal((await stat(file)).mode&0o777,0o600);
    assert.ok((await readFile(file,"utf8"))===token,"secret storage content mismatch");
  }
}
async function rawCall(token,args,host="bapx.in"){
  const payload=JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"bapx_site_status",arguments:args}});
  const value=await new Promise((resolve,reject)=>{
    const req=request(mcpUrl,{method:"POST",headers:{host,"authorization":`Bearer ${token}`,"content-type":"application/json","content-length":Buffer.byteLength(payload)},signal:AbortSignal.timeout(5000),agent:false},res=>{
      const chunks=[];let size=0;
      res.on("data",chunk=>{size+=chunk.length;if(size>16384)res.destroy(new Error("oversize response"));else chunks.push(chunk)});
      res.once("error",reject);res.once("end",()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString("utf8")}));
    });req.once("error",reject);req.end(payload);
  });
  assertNoToken(value.body);return {status:value.status,json:value.body?JSON.parse(value.body):null};
}
function assertPublication(receipt,scope,revision){
  assert.deepEqual(receipt,{
    ok:true,command:"hosting.publication",scope:"operator-publication-fixture",authorization:"operator_issued_publication",
    publication:{hostname:`${scope[0]}.app.bapx.in`,revision},hostingRuntime:"blocked",paidEntitlement:"unverified",httpsVerified:false,
  });
}
function start(file,args,vars){
  const p=spawn(file,args,{env:vars,cwd:home,detached:true,stdio:["ignore","pipe","pipe"]});
  p.stdout.on("data",chunk=>{appTail=(appTail+chunk).slice(-30000)});
  p.stderr.on("data",chunk=>{appTail=(appTail+chunk).slice(-30000)});
  return p;
}
async function stop(p){
  if(!p)return;
  const done=p.exitCode!==null||p.signalCode!==null?Promise.resolve():new Promise(r=>p.once("exit",r));
  try{process.kill(-p.pid,"SIGKILL");}catch(err){if(err.code!=="ESRCH")throw err}
  await Promise.race([done,delay(5000).then(()=>{throw Error("fixture server did not stop")})]);
}
try {
  for(const d of [home,data,web,webdata,releases,snapshot])await mkdir(d,{mode:0o700});
  for(const file of ["index.html","privacy/index.html","mediahub/index.html","docs/index.html"]){
    const path=join(web,file);await mkdir(join(path,".."),{recursive:true});await writeFile(path,"Fixture page");
  }
  const revA=await release(a,"fictional tenant A first");
  const revB=await release(b,"fictional tenant B");
  const grantA=await issue(a), grantB=await issue(b);
  // Actor cannot mint an existing sibling's site using tenant A ownership.
  const wrong=await coreCmd(["site-connector","issue","hosting-cli-fixture",b[0],...a.slice(1)]);
  assert.notEqual(wrong.code,0,"cross-tenant issuance must fail");
  assertNoToken(wrong.stdout+wrong.stderr);
  coreProcess=start(core,["serve-web"],coreEnv);
  await waitFor(`http://127.0.0.1:${webPort}/healthz`,async r=>r.ok&&(await r.json()).ready===true,coreProcess);
  appProcess=start(process.execPath,[join(pkg,"dist/bb-app.js"),"--data-dir",data,"--server-port",String(appPort),"--host-daemon-port",String(daemonPort)],{
    ...env,BAPX_HOSTING_OPERATOR_FIXTURE:"1",BAPX_HOSTING_FIXTURE_CONNECTOR_URL:mcpUrl,
  });
  await waitFor(appUrl+"/health",async r=>r.ok&&(await r.json()).ok===true,appProcess);
  // Actual installed plugin discovery; no synthetic SDK registration stub.
  let listed;
  for(let i=0;i<90;i++){
    listed=await cliCall(["plugin","list","--json"]);
    if(listed.code===0&&JSON.parse(listed.stdout).plugins.some(p=>p.id==="hosting"&&p.status==="running"))break;
    await delay(500);
  }
  assert.ok(listed.code===0&&JSON.parse(listed.stdout).plugins.some(p=>p.id==="hosting"&&p.status==="running"));
  console.log("PASS real installed bapx-cli Hosting plugin running");
  assert.equal((await cliCall(["hosting","status","--json"])).code,2);
  assert.equal((await cliCall(["hosting","list","--json"])).code,2);
  assert.equal((await publication(2)).error.code,"publication_grant_missing");
  console.log("PASS no credential and paid hosting status/list remain blocked");

  await secret(grantA.accessToken);
  assertPublication(await publication(0),a,revA);
  console.log("PASS existing operator warrant plus installed secret storage reads real selected A publication");

  const raw=await rawCall(grantA.accessToken,{slug:b[0],project:b[3]});
  assert.equal(raw.status,200);assert.equal(raw.json.error.code,-32602);
  assert.equal((await rawCall(grantA.accessToken,{},"docs.bapx.in")).status,404);
  const hints=await publication(2,{ROOM_PROJECT_ID:b[3],ROOM_THREAD_ID:"forged-thread"});
  assert.equal(hints.error.code,"managed_context_not_authorized");
  assert.notEqual((await cliCall(["hosting","publication","--json","--site",b[0]])).code,0);
  const unauth=await fetch(appUrl+"/api/v1/plugins/hosting/cli",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({argv:["publication","--json"]})});
  assert.equal(unauth.status,401);
  console.log("PASS sibling arguments, forged project/thread, cross-owner issuance and untrusted caller denied");

  const revA2=await release(a,"fictional tenant A second");
  assert.notEqual(revA2,revA);assertPublication(await publication(0),a,revA2);
  console.log("PASS same real grant reads current selected revision, not cached old content");
  await secret(grantB.accessToken);assertPublication(await publication(0),b,revB);
  console.log("PASS independent real B grant reads only B, no access from A");

  const fake=grantA.accessToken.slice(0,-1)+(grantA.accessToken.endsWith("a")?"b":"a");
  await secret(fake);assert.equal((await publication(2)).error.code,"publication_grant_denied");
  await secret(grantA.accessToken);assert.equal((await coreCmd(["site-connector","revoke",grantA.connectionId])).code,0);
  assert.equal((await publication(2)).error.code,"publication_grant_denied");
  await secret(null);
  assert.equal((await publication(2)).error.code,"publication_grant_missing");
  console.log("PASS forged and revoked credentials denied, settings clear, no bearer printed");
} finally {
  for(const id of grantIds)await coreCmd(["site-connector","revoke",id]).catch(()=>{});
  await stop(appProcess);await stop(coreProcess);
  // Fail on any bearer leakage; never dump raw subprocess logs.
  assertNoToken(appTail);
  await rm(root,{recursive:true,force:true});
}

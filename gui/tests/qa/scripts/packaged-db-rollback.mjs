import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";

const [oldArg, newArg] = process.argv.slice(2);
assert.ok(oldArg && newArg && resolve(oldArg) !== resolve(newArg), "two separate built package roots required");
const old = resolve(oldArg), candidate = resolve(newArg);
const root = await mkdtemp(join(tmpdir(), "bapx-packaged-rollback-"));
const home = join(root, "home"), data = join(root, "data");
await mkdir(home); await mkdir(data);
const canonical = join(data, "bb.db");
const port = 49178, hostPort = 49179, url = `http://127.0.0.1:${port}`;
const project = "bapx-rollback-project", thread = "bapx-rollback-thread";
const session = "bapx-rollback-session", native = "bapx-rollback-native";
const oldMarker = "bapx-rollback-first-release-committed-marker";
const newMarker = "bapx-rollback-candidate-committed-marker";
const alternateFiles = ["cloudroom.db", "cloudroom.db-wal", "cloudroom.db-shm", "cloudroom.db-journal", "cloudroom.db.migrate.lock"];
let child = null;
let output = "";

async function healthy() {
  try {
    const response = await fetch(url + "/health", { signal: AbortSignal.timeout(800) });
    if (response.ok) return await response.json();
  } catch {}
  return null;
}
function launch(packageRoot, phase, dataDir = data) {
  assert.equal(child, null, "previous packaged process must have exited");
  output = "";
  const entry = join(packageRoot, "server/dist/index.js");
  assert.ok(existsSync(entry), "actual bb-app package server entry is missing");
  child = spawn(process.execPath, [entry], {
    cwd: home,
    detached: true,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_CACHE_HOME: join(home, ".cache"),
      NODE_ENV: "production",
      BB_DATA_DIR: dataDir,
      ROOM_DATA_DIR: dataDir,
      BB_SERVER_PORT: String(port),
      BB_HOST_DAEMON_PORT: String(hostPort),
      BB_SERVER_BIND_HOST: "127.0.0.1",
      BB_SERVER_LAUNCH_ID: phase,
      BB_TELEMETRY: "false",
      CLOUDROOM_TELEMETRY: "false",
      DO_NOT_TRACK: "1",
      CLOUDROOM_WEBSITE_URL: "http://127.0.0.1:1",
      BB_MARKETPLACE_URL: "http://127.0.0.1:1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const running = child;
  running.stdout.on("data", chunk => { output = (output + chunk).slice(-120_000); });
  running.stderr.on("data", chunk => { output = (output + chunk).slice(-120_000); });
  return new Promise((resolveExit, reject) => {
    running.once("error", reject);
    running.once("exit", (code, signal) => resolveExit({ code, signal }));
  });
}
async function start(packageRoot, phase) {
  assert.equal(await healthy(), null, "unexpected surviving packaged server");
  launch(packageRoot, phase);
  for (let remaining = 120; remaining > 0; remaining--) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Packaged server exited before ${phase} health: ${child.exitCode}\n${output}`);
    }
    const health = await healthy();
    if (health) {
      assert.deepEqual(health, { ok: true, launchId: phase });
      assert.ok(existsSync(canonical));
      await assertNaming(data);
      console.log(`PASS ${phase} genuine packaged server /health and established bb.db`);
      return;
    }
    await delay(500);
  }
  throw new Error(`No health for ${phase}\n${output}`);
}
async function stop(signal = "SIGKILL") {
  if (!child) return;
  const current = child;
  const exited = current.exitCode !== null || current.signalCode !== null
    ? Promise.resolve()
    : new Promise(resolveExit => current.once("exit", resolveExit));
  try { process.kill(-current.pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
  await Promise.race([
    exited,
    delay(15_000).then(() => { throw new Error("packaged process failed to stop"); }),
  ]);
  // The server and detached group are not allowed to run during the next generation.
  try { process.kill(-current.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  child = null;
  assert.equal(await healthy(), null);
}
async function assertNaming(directory) {
  const names = await readdir(directory);
  for (const name of alternateFiles) assert.ok(!names.includes(name), `alternate file appeared: ${name}`);
}
function sql(fn) {
  const db = new DatabaseSync(canonical);
  try { return fn(db); } finally { db.close(); }
}
function readState(expectedMarkers) {
  return sql(db => {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const saved = db.prepare("SELECT id, project_id, archived_at FROM threads WHERE id=?").get(thread);
    assert.equal(saved?.id, thread);
    assert.equal(saved?.project_id, project);
    assert.ok(saved.archived_at);
    const identity = db.prepare("SELECT thread_id, session_id, native_id FROM cloudroom_threads WHERE thread_id=?").get(thread);
    assert.deepEqual({ ...identity }, { thread_id: thread, session_id: session, native_id: native });
    const rows = db.prepare("SELECT id, sequence, data, provider_thread_id FROM events WHERE thread_id=? AND item_kind='agentMessage' ORDER BY sequence").all(thread);
    assert.deepEqual(rows.map(row => JSON.parse(row.data).item.text), expectedMarkers);
    assert.ok(rows.every(row => row.provider_thread_id === native));
    return db.prepare("PRAGMA table_info(plugins)").all().some(row => row.name === "changed_at");
  });
}
function addTurn(db, index, marker) {
  const ts = Date.now(), turnId = `rollback-turn-${index}`, itemId = `rollback-item-${index}`;
  const statement = db.prepare("INSERT INTO events (id,thread_id,scope_kind,turn_id,provider_thread_id,sequence,type,item_id,item_kind,data,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  const add = (offset,type,item,kind,payload) => statement.run(`rollback-event-${index}-${offset}`,thread,"turn",turnId,native,index*3+offset,type,item,kind,JSON.stringify(payload),ts);
  add(1,"turn/started",null,null,{providerThreadId:native});
  add(2,"item/completed",itemId,"agentMessage",{item:{type:"agentMessage",id:itemId,text:marker}});
  add(3,"turn/completed",null,null,{providerThreadId:native,status:"completed"});
}
function seedA() {
  sql(db => {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE");
    const now = Date.now();
    db.prepare("INSERT INTO projects(id,name,created_at,updated_at) VALUES (?,?,?,?)").run(project,"Synthetic rollback fixture",now,now);
    db.prepare("INSERT INTO threads(id,execution_target,project_id,provider_id,title,status,archived_at,latest_attention_at,created_at,updated_at) VALUES (?,?,?,?,?,'idle',?,?,?,?)").run(thread,"cloud",project,"codex","Synthetic rollback thread",now,now,now,now);
    db.prepare("INSERT INTO cloudroom_threads(thread_id,core_url,start_request_id,session_id,model,reasoning,native_id) VALUES (?,?,?,?,?,?,?)").run(thread,"http://127.0.0.1:1","bapx-rollback-start",session,"fixture-model","medium",native);
    addTurn(db,0,oldMarker);
    db.exec("COMMIT");
  });
}
function seedB() {
  sql(db => {
    db.exec("PRAGMA foreign_keys=ON; PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE");
    addTurn(db,1,newMarker);
    db.exec("COMMIT");
  });
}
async function requireWal(marker) {
  const wal = canonical + "-wal";
  assert.ok((await stat(wal)).size > 32, "committed WAL is absent");
  assert.ok((await readFile(wal)).includes(Buffer.from(marker)), "committed marker not present in WAL");
}
async function checkThreadApi() {
  const res = await fetch(url + "/api/v1/threads/" + thread, { signal: AbortSignal.timeout(5_000) });
  assert.ok(res.ok, `actual thread endpoint returned ${res.status}`);
  const body = await res.json();
  assert.equal(body.id,thread);
  assert.equal(body.projectId,project);
  assert.equal(body.title,"Synthetic rollback thread");
}
async function alternateRefuses() {
  // Independent data directory; no other process or actual account is involved.
  const rejected = join(root,"alternate");
  await mkdir(rejected);
  const alternate = join(rejected,"cloudroom.db-wal");
  const bytes = Buffer.from("synthetic alternate WAL marker - must remain untouched");
  await writeFile(alternate,bytes);
  const exit = launch(candidate,"alternate-refusal",rejected);
  const result = await Promise.race([
    exit,
    delay(30_000).then(() => { throw new Error("alternate file did not fail closed"); }),
  ]);
  assert.equal(result.code,1);
  assert.match(output,/reconcile both database file sets offline/);
  assert.equal(await healthy(),null);
  assert.equal(existsSync(join(rejected,"bb.db")),false);
  assert.deepEqual(await readFile(alternate),bytes);
  child = null;
  console.log("PASS genuine packaged candidate rejects alternate WAL before canonical creation, bytes preserved");
}

try {
  await start(old,"old-A");
  seedA();
  assert.equal(readState([oldMarker]),false,"base must not have candidate additive column");
  await checkThreadApi();
  await requireWal(oldMarker);
  await stop();
  await requireWal(oldMarker);
  console.log("PASS old A committed marker survived stopped-process WAL");

  await start(candidate,"candidate-B");
  assert.equal(readState([oldMarker]),true,"candidate migration not applied");
  await checkThreadApi();
  seedB();
  assert.equal(readState([oldMarker,newMarker]),true);
  await requireWal(newMarker);
  await stop();
  await requireWal(newMarker);
  console.log("PASS candidate B migrated actual database and committed marker survived stopped-process WAL");

  await start(old,"old-A-rollback");
  assert.equal(readState([oldMarker,newMarker]),true,"old release cannot read the upgraded schema and both committed events");
  await checkThreadApi();
  await stop("SIGTERM");
  await assertNaming(data);
  console.log("PASS rollback old A reopened same thread, project, session/native IDs and both events; new additive schema retained");
  await alternateRefuses();
} catch (error) {
  console.error(output);
  throw error;
} finally {
  await stop().catch(error => console.error(error));
  await rm(root,{recursive:true,force:true});
}

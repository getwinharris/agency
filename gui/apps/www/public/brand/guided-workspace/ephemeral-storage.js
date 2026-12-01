for (const name of ["localStorage","sessionStorage"]) {
  const entries = new Map();
  Object.defineProperty(window, name, {value: Object.freeze({
    get length() { return entries.size; },
    key(i) { return Array.from(entries.keys())[i] ?? null; },
    getItem(k) { return entries.get(String(k)) ?? null; },
    setItem(k,v) { entries.set(String(k), String(v)); },
    removeItem(k) { entries.delete(String(k)); },
    clear() { entries.clear(); },
  })});
}
// This fixture never calls a service. The in-bundle sample owns the tour state.
Object.defineProperty(window, "fetch", {value: async () => new Response(null, {status: 404})});
// Diff syntax workers are not needed for the workspace tour.
Object.defineProperty(window, "Worker", {value: class DemoWorker extends EventTarget {
  postMessage() {}
  terminate() {}
}});

# Restart-safe hosting fixture (#162)

1. Write subprocess acceptance tests for approved deployment, restart after build,
   loss of the publish receipt, identical source in two projects, and concurrent
   resumes. Use separate temporary run and provider databases.
2. Implement the fixture with immutable build and preview IDs, explicit preview
   approval, and a scoped operation ID. The fixture provider commits under a
   unique ID and can look that ID up after a worker dies. It never changes real
   hosting. Verify the served fixture over loopback before marking it verified.
3. Check generated inventory, run the fixture suite and a real Chromium smoke
   against the served fixture. Keep candidate changes off main; review evidence
   before wiring existing Loops and the shared CLI/dashboard.

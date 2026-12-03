// Preload for every `bun test` run (bunfig.toml). The host may have `isymcp admin on`
// (root marker /var/lib/isymcp-admin/uid-<uid>), which opens every gate; tests that expect
// DENY would then read host state instead of their own. This only turns admin OFF and is
// inherited by CLI subprocesses. Tests that need admin ON mock adminEnabled explicitly.
process.env.ISYMCP_ADMIN_FORCE_OFF = "1";

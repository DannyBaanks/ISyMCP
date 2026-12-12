import { adminModule } from "../../src/cli/commands/admin";
try {
  await adminModule.run(process.argv[2], process.argv.slice(3).filter(Boolean), { root: process.cwd(), help: () => {} });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

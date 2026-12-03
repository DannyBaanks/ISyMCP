import { adminModule } from "../../src/cli/commands/admin";
try {
  await adminModule.run(process.argv[2], [], { root: process.cwd(), help: () => {} });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

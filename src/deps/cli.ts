#!/usr/bin/env node
import { runManagedToolCli } from "./managed-binary.ts";

try {
  process.exitCode = runManagedToolCli(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
}

// Windows-only entry point of the detached local embedding service supervisor.
import { spawn } from "node:child_process";

const daemon = spawn(process.argv[2], ["serve"], {
  windowsHide: true,
  stdio: "ignore",
});
daemon.once("error", () => {
  process.exitCode = 1;
});
daemon.once("exit", (code) => {
  process.exitCode = code ?? 1;
});

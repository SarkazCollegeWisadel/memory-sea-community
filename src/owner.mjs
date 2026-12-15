import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createInterface } from "node:readline/promises";

const script = fileURLToPath(new URL("../scripts/verify-owner.ps1", import.meta.url));

function windows(draft, digest) {
  const exe = path.join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  return new Promise(resolve => {
    const child = spawn(exe, ["-NoProfile", "-NonInteractive", "-STA", "-File", script], {
      windowsHide: true, timeout: 180000, stdio: ["pipe", "pipe", "ignore"],
      env: Object.fromEntries(["SystemRoot","WINDIR","TEMP","TMP","USERPROFILE","LOCALAPPDATA","APPDATA","ProgramFiles"]
        .map(k => [k, process.env[k]]))
    });
    let output = "";
    child.on("error", () => resolve(false));
    child.stdin.on("error", () => resolve(false));
    child.stdout.setEncoding("utf8").on("data", s => { output += s; });
    child.on("close", status => resolve(status === 0 && output.trim() === digest));
    child.stdin.end(JSON.stringify({ ...draft, digest }));
  });
}

export async function verifyOwner(draft, digest) {
  if (process.platform === "win32") return windows(draft, digest);
  if (!process.stdin.isTTY || !process.stderr.isTTY) return false;
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const code = digest.slice(0, 12);
    const answer = await terminal.question(JSON.stringify(draft, null, 2) +
      "\nTo apply exactly this change type " + code + " here, or Enter to cancel. ",
      { signal: AbortSignal.timeout(120000) });
    return answer === code;
  } catch { return false; }
  finally { terminal.close(); }
}

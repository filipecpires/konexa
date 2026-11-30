import { spawn } from "node:child_process";

export interface ExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  canceled: boolean;
  error: string | null;
}

export const MAX_OUTPUT_BYTES = 512 * 1024;

/**
 * Executa `argv` SEM shell, entregando `input` via stdin. Nada é interpolado
 * em linha de comando. Mata o processo no timeout ou no cancelamento.
 */
export function runCommand(
  argv: string[],
  input: string,
  opts: { timeoutMs: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal; cwd?: string },
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const [cmd, ...args] = argv;
    if (!cmd) {
      resolve({ exitCode: null, stdout: "", stderr: "", timedOut: false, canceled: false, error: "comando vazio" });
      return;
    }
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    let timedOut = false;
    let canceled = false;
    let settled = false;
    const child = spawn(cmd, args, {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      env: opts.env ?? process.env,
      cwd: opts.cwd,
      windowsHide: true,
    });
    const finish = (r: Omit<ExecResult, "stdout" | "stderr" | "timedOut" | "canceled">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({
        ...r,
        stdout: stdout.toString("utf8"),
        stderr: stderr.toString("utf8"),
        timedOut,
        canceled,
      });
    };
    const kill = () => {
      if (child.exitCode === null) child.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    const onAbort = () => {
      canceled = true;
      kill();
    };
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener("abort", onAbort);

    child.stdout.on("data", (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout = Buffer.concat([stdout, d]).subarray(0, MAX_OUTPUT_BYTES);
    });
    child.stderr.on("data", (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr = Buffer.concat([stderr, d]).subarray(0, MAX_OUTPUT_BYTES);
    });
    child.on("error", (err) => finish({ exitCode: null, error: err.message }));
    child.on("close", (code) => finish({ exitCode: code, error: null }));
    child.stdin.on("error", () => {
      /* processo pode fechar stdin cedo; o resultado vem por 'close' */
    });
    child.stdin.end(input, "utf8");
  });
}

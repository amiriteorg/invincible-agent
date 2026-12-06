import { PtySession, ptyBackend, type Backend } from "./pty.ts";

export interface TerminalHost {
  /** Where session scripts go. */
  dir: string;
  /** The bash tool's current directory. */
  cwd(): string;
  /** The environment a terminal starts with. */
  env(): NodeJS.ProcessEnv;
  shellPath: string;
  /** Shell code that restores the bash tool's environment inside the terminal. */
  prelude(): string;
}

/** The session's terminals: started by terminal_start, used by terminal_send, stopped by terminal_close or at the end. */
export class TerminalManager {
  private readonly host: TerminalHost;
  private readonly sessions = new Map<string, PtySession>();
  private count = 0;

  constructor(host: TerminalHost) {
    this.host = host;
  }

  get backend(): Backend | null {
    return ptyBackend();
  }

  async start(command: string, rows: number, cols: number): Promise<PtySession> {
    const backend = ptyBackend();
    if (!backend) throw new Error("no pseudo-terminal is available");
    const id = `term${++this.count}`;
    const session = await PtySession.start(
      { id, command, cwd: this.host.cwd(), env: this.host.env(), rows, cols, shellPath: this.host.shellPath, prelude: this.host.prelude(), dir: this.host.dir },
      backend,
    );
    this.sessions.set(id, session);
    return session;
  }

  get(id: string): PtySession | undefined {
    return this.sessions.get(id.trim());
  }

  list(): PtySession[] {
    return [...this.sessions.values()];
  }

  async close(id: string): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    await session.close();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => s.close()));
  }
}

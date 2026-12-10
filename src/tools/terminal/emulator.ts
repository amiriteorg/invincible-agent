/**
 * A terminal screen: what a program's output looks like on a VT100/xterm of `rows` × `cols`, as text. Enough of
 * xterm for shells, REPLs and full-screen programs (vim, less, top, curses UIs):
 *
 * - printing with autowrap; CR, LF, BS, TAB; the scroll region (DECSTBM), index and reverse index;
 * - cursor moves (CUU/CUD/CUF/CUB, CNL/CPL, CHA/HPA, VPA, CUP/HVP), save and restore (DECSC/DECRC, CSI s/u);
 * - erasing (ED, EL, ECH), inserting and deleting characters and lines (ICH, DCH, IL, DL), scrolling (SU, SD);
 * - the alternate screen (1049, 1047, 47), origin mode, autowrap, insert mode, application cursor keys;
 * - DEC line drawing (ESC ( 0), so curses boxes come out as box characters;
 * - answers to cursor-position, status and device-attribute queries (DSR, DA), which some programs wait for.
 *
 * Colors and other attributes are ignored. Lines that scroll off the top of the main screen are kept (a few
 * thousand), so a reader can see what went past since it last looked.
 */

const DEC_GRAPHICS: Record<string, string> = {
  "`": "◆",
  a: "▒",
  f: "°",
  g: "±",
  j: "┘",
  k: "┐",
  l: "┌",
  m: "└",
  n: "┼",
  o: "⎺",
  p: "⎻",
  q: "─",
  r: "⎼",
  s: "⎽",
  t: "├",
  u: "┤",
  v: "┴",
  w: "┬",
  x: "│",
  y: "≤",
  z: "≥",
  "{": "π",
  "|": "≠",
  "}": "£",
  "~": "·",
};

const SCROLLBACK = 5000;

interface Cursor {
  x: number;
  y: number;
}

type State = "ground" | "esc" | "csi" | "osc" | "string" | "charset" | "escHash";

export class Screen {
  readonly cols: number;
  readonly rows: number;
  /** Something the program asked that a terminal answers (a cursor-position report): written back to its input. */
  onReply: (data: string) => void = () => {};
  /** An OSC sequence the program sent (its payload), for whoever wants it. */
  onOsc: (payload: string) => void = () => {};

  private lines: string[][];
  private mainLines: string[][] | null = null;
  private cursor: Cursor = { x: 0, y: 0 };
  private saved: Cursor = { x: 0, y: 0 };
  private mainSaved: Cursor | null = null;
  private wrapPending = false;
  private top = 0;
  private bottom: number;
  private autowrap = true;
  private originMode = false;
  private insertMode = false;
  private cursorKeysApp = false;
  private cursorVisible = true;
  private g0Graphics = false;
  private g1Graphics = false;
  private shiftOut = false;
  private tabs: Set<number>;
  private readonly scrollback: string[] = [];
  /** Lines added to the scrollback since `takeScrolled` was last called. */
  private scrolledSince = 0;

  private state: State = "ground";
  private params = "";
  private intermediates = "";
  private oscText = "";
  private charsetTarget = "";

  constructor(rows = 24, cols = 80) {
    this.rows = rows;
    this.cols = cols;
    this.bottom = rows - 1;
    this.lines = Array.from({ length: rows }, () => this.blankLine());
    this.tabs = new Set(Array.from({ length: Math.ceil(cols / 8) }, (_, i) => i * 8));
  }

  /** Arrow keys are sent as ESC O A (application mode, set by vim and less) or ESC [ A. */
  get applicationCursorKeys(): boolean {
    return this.cursorKeysApp;
  }

  get alternate(): boolean {
    return this.mainLines !== null;
  }

  /** The cursor, 1-based, and whether the program shows it. */
  get cursorPosition(): { row: number; col: number; visible: boolean } {
    return { row: this.cursor.y + 1, col: Math.min(this.cursor.x, this.cols - 1) + 1, visible: this.cursorVisible };
  }

  private blankLine(): string[] {
    return new Array<string>(this.cols).fill(" ");
  }

  /** The screen as text: each row trimmed at the right, blank rows at the bottom left out. */
  text(): string {
    const rows = this.lines.map((l) => l.join("").trimEnd());
    while (rows.length && rows[rows.length - 1] === "") rows.pop();
    return rows.join("\n");
  }

  /** The lines that scrolled off the top since the last call (the main screen's; never the alternate one's). */
  takeScrolled(): string[] {
    const n = Math.min(this.scrolledSince, this.scrollback.length);
    this.scrolledSince = 0;
    return n ? this.scrollback.slice(this.scrollback.length - n) : [];
  }

  write(data: string): void {
    for (const ch of data) this.feed(ch);
  }

  private feed(ch: string): void {
    const code = ch.codePointAt(0)!;
    switch (this.state) {
      case "ground":
        if (code === 0x1b) this.state = "esc";
        else if (code < 0x20 || code === 0x7f) this.control(code);
        else this.print(ch);
        return;
      case "esc":
        this.escape(ch);
        return;
      case "csi":
        if (code >= 0x30 && code <= 0x3f) this.params += ch;
        else if (code >= 0x20 && code <= 0x2f) this.intermediates += ch;
        else if (code >= 0x40 && code <= 0x7e) {
          this.state = "ground";
          this.csi(ch);
        } else if (code === 0x1b) this.state = "esc";
        else if (code < 0x20) this.control(code);
        else this.state = "ground";
        return;
      case "osc":
        if (code === 0x07) {
          this.state = "ground";
          this.onOsc(this.oscText);
        } else if (code === 0x1b) {
          // ESC \ ends it (the backslash is swallowed by the escape state).
          this.state = "esc";
          this.onOsc(this.oscText);
        } else if (this.oscText.length < 4096) this.oscText += ch;
        return;
      case "string":
        // DCS, SOS, PM, APC: skipped up to ST (ESC \) or BEL.
        if (code === 0x1b) this.state = "esc";
        else if (code === 0x07) this.state = "ground";
        return;
      case "charset":
        if (this.charsetTarget === "(") this.g0Graphics = ch === "0";
        else if (this.charsetTarget === ")") this.g1Graphics = ch === "0";
        this.state = "ground";
        return;
      case "escHash":
        if (ch === "8") {
          // DECALN: fill the screen with E.
          this.lines = Array.from({ length: this.rows }, () => new Array<string>(this.cols).fill("E"));
        }
        this.state = "ground";
        return;
    }
  }

  private control(code: number): void {
    switch (code) {
      case 0x08:
        if (this.cursor.x >= this.cols) this.cursor.x = this.cols - 1;
        if (this.cursor.x > 0) this.cursor.x--;
        this.wrapPending = false;
        break;
      case 0x09: {
        let x = this.cursor.x + 1;
        while (x < this.cols - 1 && !this.tabs.has(x)) x++;
        this.cursor.x = Math.min(x, this.cols - 1);
        this.wrapPending = false;
        break;
      }
      case 0x0a:
      case 0x0b:
      case 0x0c:
        this.lineFeed();
        break;
      case 0x0d:
        this.cursor.x = 0;
        this.wrapPending = false;
        break;
      case 0x0e:
        this.shiftOut = true;
        break;
      case 0x0f:
        this.shiftOut = false;
        break;
      default:
        break;
    }
  }

  private print(ch: string): void {
    let c = ch;
    if (this.shiftOut ? this.g1Graphics : this.g0Graphics) c = DEC_GRAPHICS[ch] ?? ch;
    if (this.wrapPending) {
      if (this.autowrap) {
        this.cursor.x = 0;
        this.lineFeed();
      }
      this.wrapPending = false;
    }
    const line = this.lines[this.cursor.y]!;
    if (this.insertMode) {
      line.splice(this.cursor.x, 0, c);
      line.length = this.cols;
    } else line[this.cursor.x] = c;
    if (this.cursor.x >= this.cols - 1) {
      this.cursor.x = this.cols - 1;
      this.wrapPending = true;
    } else this.cursor.x++;
  }

  private lineFeed(): void {
    this.wrapPending = false;
    if (this.cursor.y === this.bottom) this.scrollUp(1);
    else if (this.cursor.y < this.rows - 1) this.cursor.y++;
  }

  private reverseIndex(): void {
    this.wrapPending = false;
    if (this.cursor.y === this.top) this.scrollDown(1);
    else if (this.cursor.y > 0) this.cursor.y--;
  }

  /** Scrolls the region up: its top lines leave (into the scrollback, from the full main screen). */
  private scrollUp(n: number): void {
    const count = Math.min(n, this.bottom - this.top + 1);
    for (let i = 0; i < count; i++) {
      const [gone] = this.lines.splice(this.top, 1);
      this.lines.splice(this.bottom, 0, this.blankLine());
      if (this.top === 0 && !this.mainLines && gone) {
        this.scrollback.push(gone.join("").trimEnd());
        this.scrolledSince++;
        if (this.scrollback.length > SCROLLBACK) this.scrollback.splice(0, this.scrollback.length - SCROLLBACK);
      }
    }
  }

  private scrollDown(n: number): void {
    const count = Math.min(n, this.bottom - this.top + 1);
    for (let i = 0; i < count; i++) {
      this.lines.splice(this.bottom, 1);
      this.lines.splice(this.top, 0, this.blankLine());
    }
  }

  private escape(ch: string): void {
    this.state = "ground";
    switch (ch) {
      case "[":
        this.state = "csi";
        this.params = "";
        this.intermediates = "";
        return;
      case "]":
        this.state = "osc";
        this.oscText = "";
        return;
      case "P":
      case "X":
      case "^":
      case "_":
        this.state = "string";
        return;
      case "(":
      case ")":
      case "*":
      case "+":
        this.state = "charset";
        this.charsetTarget = ch;
        return;
      case "#":
        this.state = "escHash";
        return;
      case "7":
        this.saved = { ...this.cursor };
        return;
      case "8":
        this.cursor = { ...this.saved };
        this.wrapPending = false;
        return;
      case "D":
        this.lineFeed();
        return;
      case "E":
        this.cursor.x = 0;
        this.lineFeed();
        return;
      case "M":
        this.reverseIndex();
        return;
      case "H":
        this.tabs.add(this.cursor.x);
        return;
      case "c":
        this.reset();
        return;
      default:
        // ESC \ (string terminator), ESC = / ESC > (keypad modes) and the rest: nothing to draw.
        return;
    }
  }

  private reset(): void {
    this.lines = Array.from({ length: this.rows }, () => this.blankLine());
    this.mainLines = null;
    this.cursor = { x: 0, y: 0 };
    this.saved = { x: 0, y: 0 };
    this.top = 0;
    this.bottom = this.rows - 1;
    this.autowrap = true;
    this.originMode = false;
    this.insertMode = false;
    this.cursorKeysApp = false;
    this.cursorVisible = true;
    this.g0Graphics = this.g1Graphics = this.shiftOut = false;
    this.wrapPending = false;
  }

  private moveTo(x: number, y: number): void {
    const minY = this.originMode ? this.top : 0;
    const maxY = this.originMode ? this.bottom : this.rows - 1;
    this.cursor.x = Math.max(0, Math.min(this.cols - 1, x));
    this.cursor.y = Math.max(minY, Math.min(maxY, y));
    this.wrapPending = false;
  }

  private eraseLine(y: number, from: number, to: number): void {
    const line = this.lines[y]!;
    for (let x = Math.max(0, from); x < Math.min(this.cols, to); x++) line[x] = " ";
  }

  private setMode(privateMode: boolean, params: number[], on: boolean): void {
    for (const p of params) {
      if (!privateMode) {
        if (p === 4) this.insertMode = on;
        continue;
      }
      switch (p) {
        case 1:
          this.cursorKeysApp = on;
          break;
        case 6:
          this.originMode = on;
          this.moveTo(0, this.originMode ? this.top : 0);
          break;
        case 7:
          this.autowrap = on;
          break;
        case 25:
          this.cursorVisible = on;
          break;
        case 47:
        case 1047:
        case 1049:
          if (on && !this.mainLines) {
            if (p === 1049) this.mainSaved = { ...this.cursor };
            this.mainLines = this.lines;
            this.lines = Array.from({ length: this.rows }, () => this.blankLine());
          } else if (!on && this.mainLines) {
            this.lines = this.mainLines;
            this.mainLines = null;
            if (p === 1049 && this.mainSaved) this.cursor = { ...this.mainSaved };
          }
          this.wrapPending = false;
          break;
        case 1048:
          if (on) this.saved = { ...this.cursor };
          else this.cursor = { ...this.saved };
          break;
        default:
          break;
      }
    }
  }

  private csi(final: string): void {
    const raw = this.params;
    const lead = raw[0];
    const marker = lead === "?" || lead === ">" || lead === "=" || lead === "<" ? lead : "";
    const body = marker ? raw.slice(1) : raw;
    const params = body === "" ? [] : body.split(";").map((p) => (p === "" ? NaN : Number.parseInt(p.split(":")[0]!, 10)));
    const arg = (i: number, fallback: number): number => {
      const v = params[i];
      return v === undefined || Number.isNaN(v) || v === 0 ? fallback : v;
    };
    const argZero = (i: number): number => {
      const v = params[i];
      return v === undefined || Number.isNaN(v) ? 0 : v;
    };
    if (this.intermediates) {
      // DECSCUSR (cursor style) and other sequences with intermediates draw nothing.
      return;
    }
    const { x, y } = this.cursor;
    switch (final) {
      case "@": {
        const line = this.lines[y]!;
        const n = Math.min(arg(0, 1), this.cols - x);
        line.splice(x, 0, ...new Array<string>(n).fill(" "));
        line.length = this.cols;
        break;
      }
      case "A":
        this.moveTo(x, Math.max(this.cursor.y < this.top ? 0 : this.top, y - arg(0, 1)));
        break;
      case "B":
      case "e":
        this.moveTo(x, Math.min(this.cursor.y > this.bottom ? this.rows - 1 : this.bottom, y + arg(0, 1)));
        break;
      case "C":
      case "a":
        this.moveTo(x + arg(0, 1), y);
        break;
      case "D":
        this.moveTo(Math.min(x, this.cols - 1) - arg(0, 1), y);
        break;
      case "E":
        this.moveTo(0, y + arg(0, 1));
        break;
      case "F":
        this.moveTo(0, y - arg(0, 1));
        break;
      case "G":
      case "`":
        this.moveTo(arg(0, 1) - 1, y);
        break;
      case "H":
      case "f":
        this.moveTo(arg(1, 1) - 1, arg(0, 1) - 1 + (this.originMode ? this.top : 0));
        break;
      case "d":
        this.moveTo(x, arg(0, 1) - 1 + (this.originMode ? this.top : 0));
        break;
      case "J": {
        const mode = argZero(0);
        if (mode === 0) {
          this.eraseLine(y, x, this.cols);
          for (let r = y + 1; r < this.rows; r++) this.lines[r] = this.blankLine();
        } else if (mode === 1) {
          for (let r = 0; r < y; r++) this.lines[r] = this.blankLine();
          this.eraseLine(y, 0, x + 1);
        } else if (mode === 2 || mode === 3) {
          this.lines = Array.from({ length: this.rows }, () => this.blankLine());
          if (mode === 3) this.scrollback.length = 0;
        }
        break;
      }
      case "K": {
        const mode = argZero(0);
        if (mode === 0) this.eraseLine(y, x, this.cols);
        else if (mode === 1) this.eraseLine(y, 0, x + 1);
        else if (mode === 2) this.eraseLine(y, 0, this.cols);
        break;
      }
      case "L":
        if (y >= this.top && y <= this.bottom) {
          const n = Math.min(arg(0, 1), this.bottom - y + 1);
          for (let i = 0; i < n; i++) {
            this.lines.splice(this.bottom, 1);
            this.lines.splice(y, 0, this.blankLine());
          }
          this.cursor.x = 0;
        }
        break;
      case "M":
        if (y >= this.top && y <= this.bottom) {
          const n = Math.min(arg(0, 1), this.bottom - y + 1);
          for (let i = 0; i < n; i++) {
            this.lines.splice(y, 1);
            this.lines.splice(this.bottom, 0, this.blankLine());
          }
          this.cursor.x = 0;
        }
        break;
      case "P": {
        const line = this.lines[y]!;
        const n = Math.min(arg(0, 1), this.cols - x);
        line.splice(x, n);
        while (line.length < this.cols) line.push(" ");
        break;
      }
      case "X":
        this.eraseLine(y, x, x + arg(0, 1));
        break;
      case "S":
        if (!marker) this.scrollUp(arg(0, 1));
        break;
      case "T":
        if (!marker && params.length <= 1) this.scrollDown(arg(0, 1));
        break;
      case "r": {
        if (marker) break;
        const t = arg(0, 1) - 1;
        const b = arg(1, this.rows) - 1;
        if (t < b && b < this.rows) {
          this.top = t;
          this.bottom = b;
          this.moveTo(0, this.originMode ? t : 0);
        }
        break;
      }
      case "s":
        if (!marker) this.saved = { ...this.cursor };
        break;
      case "u":
        if (!marker) {
          this.cursor = { ...this.saved };
          this.wrapPending = false;
        }
        break;
      case "h":
      case "l":
        this.setMode(
          marker === "?",
          params.filter((p) => !Number.isNaN(p)),
          final === "h",
        );
        break;
      case "n":
        if (marker) break;
        if (argZero(0) === 5) this.onReply("\x1b[0n");
        else if (argZero(0) === 6) {
          const row = this.cursor.y + 1 - (this.originMode ? this.top : 0);
          this.onReply(`\x1b[${row};${Math.min(this.cursor.x, this.cols - 1) + 1}R`);
        }
        break;
      case "c":
        if (marker === ">") this.onReply("\x1b[>0;0;0c");
        else if (!marker) this.onReply("\x1b[?1;2c");
        break;
      case "t":
        // Window reports some programs ask for: the text area's size in characters.
        if (argZero(0) === 18) this.onReply(`\x1b[8;${this.rows};${this.cols}t`);
        break;
      case "g":
        if (argZero(0) === 3) this.tabs.clear();
        else this.tabs.delete(x);
        break;
      default:
        // SGR (m) and the rest change how text looks, not what it says.
        break;
    }
  }
}

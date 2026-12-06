/**
 * The terminal emulator and key notation, without processes: escape sequences in, screen text out.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Screen } from "../src/tools/terminal/emulator.ts";
import { describeInput, keyBytes, keysToBytes, textToBytes } from "../src/tools/terminal/keys.ts";
import { occurrences, waitMatcher } from "../src/tools/terminal/tools.ts";

const ESC = "\x1b";
const screen = (rows: number, cols: number, ...writes: string[]): Screen => {
  const s = new Screen(rows, cols);
  for (const w of writes) s.write(w);
  return s;
};

describe("the terminal screen", () => {
  it("prints, wraps at the right edge, and returns and feeds lines", () => {
    const s = screen(4, 10, "hello\r\nworld", "\r\n0123456789abc");
    assert.equal(s.text(), "hello\nworld\n0123456789\nabc");
    assert.deepEqual(s.cursorPosition, { row: 4, col: 4, visible: true });
  });

  it("keeps the lines that scroll off the top, and hands each over once", () => {
    const s = screen(3, 20, "1\r\n2\r\n3\r\n4\r\n5");
    assert.equal(s.text(), "3\n4\n5");
    assert.deepEqual(s.takeScrolled(), ["1", "2"]);
    assert.deepEqual(s.takeScrolled(), []);
  });

  it("moves the cursor and erases (CUP, CUF, CUB, EL, ED)", () => {
    const s = screen(3, 10, "aaaaaaaaaa\r\nbbbbbbbbbb\r\ncccccccccc", `${ESC}[2;3H`, `${ESC}[K`, `${ESC}[1;5H${ESC}[1K`, `${ESC}[3;1H${ESC}[2CX${ESC}[3DY`);
    assert.equal(s.text(), "     aaaaa\nbb\nYcXccccccc");
    s.write(`${ESC}[2J`);
    assert.equal(s.text(), "");
  });

  it("inserts and deletes characters and lines (ICH, DCH, IL, DL, ECH)", () => {
    const s = screen(4, 8, "abcdef", `${ESC}[1;3H${ESC}[2@`, "\r\nline2\r\nline3\r\nline4", `${ESC}[2;1H${ESC}[1L`, `${ESC}[1;1H${ESC}[2P`);
    assert.equal(s.text(), "  cdef\n\nline2\nline3");
    s.write(`${ESC}[3;1H${ESC}[1M${ESC}[1;1H${ESC}[3X`);
    assert.equal(s.text(), "   def\n\nline3");
  });

  it("scrolls inside a scroll region (DECSTBM, IND, RI), leaving the rest alone", () => {
    const s = screen(5, 10, "top\r\nr1\r\nr2\r\nr3\r\nbottom", `${ESC}[2;4r`, `${ESC}[4;1H\nnew`);
    assert.equal(s.text(), "top\nr2\nr3\nnew\nbottom");
    s.write(`${ESC}[2;1H${ESC}M`);
    assert.equal(s.text(), "top\n\nr2\nr3\nbottom");
    assert.deepEqual(s.takeScrolled(), [], "a region's lines don't go to the scrollback");
  });

  it("switches to the alternate screen and back, restoring the cursor (1049)", () => {
    const s = screen(3, 10, "shell$ vi", `${ESC}[?1049h`, `${ESC}[Hfile text`);
    assert.equal(s.alternate, true);
    assert.equal(s.text(), "file text");
    s.write(`${ESC}[?1049l`);
    assert.equal(s.alternate, false);
    assert.equal(s.text(), "shell$ vi");
    assert.deepEqual(s.cursorPosition, { row: 1, col: 10, visible: true });
  });

  it("draws DEC line-drawing characters as box characters", () => {
    const s = screen(3, 6, `${ESC}(0lqqqqk\r\nx    x\r\nmqqqqj${ESC}(B`);
    assert.equal(s.text(), "┌────┐\n│    │\n└────┘");
  });

  it("answers cursor-position, status and device-attribute queries", () => {
    const replies: string[] = [];
    const s = new Screen(5, 20);
    s.onReply = (r) => replies.push(r);
    s.write(`abc${ESC}[6n${ESC}[5n${ESC}[c${ESC}[18t`);
    assert.deepEqual(replies, [`${ESC}[1;4R`, `${ESC}[0n`, `${ESC}[?1;2c`, `${ESC}[8;5;20t`]);
  });

  it("ignores colors, titles and other sequences that draw nothing", () => {
    const osc: string[] = [];
    const s = new Screen(2, 30);
    s.onOsc = (p) => osc.push(p);
    s.write(`${ESC}]0;window title\x07${ESC}[1;31mred${ESC}[0m ${ESC}[38;5;196mplain${ESC}[m ${ESC}[?2004h${ESC}[2 q${ESC}P1$r0m${ESC}\\done`);
    assert.equal(s.text(), "red plain done");
    assert.deepEqual(osc, ["0;window title"]);
  });

  it("tracks application cursor keys (DECCKM), as vim and less set it", () => {
    const s = screen(2, 10, `${ESC}[?1h`);
    assert.equal(s.applicationCursorKeys, true);
    s.write(`${ESC}[?1l`);
    assert.equal(s.applicationCursorKeys, false);
  });

  it("handles backspace, tabs, and a carriage return that redraws a line", () => {
    // Backspace moves the cursor back without erasing, as on a real terminal.
    const s = screen(3, 20, "a\tb\r\n50%\r100%", "\r\nabc\b\bX");
    assert.equal(s.text(), "a       b\n100%\naXc");
  });
});

describe("keystrokes", () => {
  it("turns newlines into Enter and <Key> names into their bytes", () => {
    assert.equal(textToBytes("print(1)\n", false), "print(1)\r");
    assert.equal(textToBytes("<Esc>:wq<Enter>", false), "\x1b:wq\r");
    assert.equal(textToBytes("<C-c><c-d><Ctrl+z><^L>", false), "\x03\x04\x1a\x0c");
    assert.equal(textToBytes("<Up><Down>", false), "\x1b[A\x1b[B");
    assert.equal(textToBytes("<Up><Down>", true), "\x1bOA\x1bOB", "application cursor mode");
    assert.equal(textToBytes("<M-x><Alt-Left>", false), "\x1bx\x1b\x1b[D");
    assert.equal(textToBytes("<F5><PageDown><Tab><Backspace><Space>", false), "\x1b[15~\x1b[6~\t\x7f ");
  });

  it("leaves text that only looks like a key alone", () => {
    assert.equal(textToBytes("if a < b and c > d", false), "if a < b and c > d");
    assert.equal(textToBytes("<div>hi</div>", false), "<div>hi</div>");
    assert.equal(textToBytes("x <lt> y", false), "x < y");
  });

  it("reads tmux send-keys lists", () => {
    assert.equal(keysToBytes(["ls -la", "Enter"], false), "ls -la\r");
    assert.equal(keysToBytes(["C-c"], false), "\x03");
    assert.equal(keysToBytes(["Escape", ":q!", "Enter"], false), "\x1b:q!\r");
    assert.equal(keyBytes("BSpace", false), "\x7f");
    assert.equal(keyBytes("S-Tab", false), "\x1b[Z");
    assert.equal(keyBytes("hello", false), null);
  });

  it("describes keystrokes for a title", () => {
    assert.equal(describeInput("ls\n\x03\x1b"), "ls⏎^C⎋");
  });
});

describe("waiting for text", () => {
  it("finds text as written or as a regular expression", () => {
    assert.equal(occurrences("deploy@box:~$ ls\ndeploy@box:~$", "deploy@box:~$ "), 2, "literally, without its trailing space");
    assert.equal(occurrences("Continue (yes/no/[fingerprint])?", "(yes/no/[fingerprint])?"), 1);
    assert.equal(occurrences(">>> 6*7\n42\n>>>", "^42$"), 1, "as a regular expression");
    assert.equal(occurrences("nothing here", "missing"), 0);
  });

  it("counts only what keystrokes produced, not a prompt already on the screen", () => {
    const before = "deploy@box:~$";
    const met = waitMatcher("deploy@box:~$ ", before);
    assert.equal(met({ screen: before, output: "" }), false, "the old prompt doesn't count");
    assert.equal(met({ screen: `${before} cat t\nabc123\n${before}`, output: "cat t\nabc123\ndeploy@box:~$ " }), true);
    assert.equal(met({ screen: `${before}\n${before}`, output: "" }), true, "once more on the screen than before");
    assert.equal(waitMatcher("Username:", null)({ screen: "Username:", output: "" }), true, "with no keystrokes, the screen as it is");
  });
});

/** Drives the Ink search picker through a real Ink root with real key bytes. */
import { PassThrough, Writable } from "node:stream";
import { expect, test } from "bun:test";
import { render } from "ink";
import { InputProvider } from "../contexts/InputContext";
import { SearchSelect } from "./SearchSelect";

const CTRL_X = "\x18";
const ESCAPE = "\x1b";
const ENTER = "\r";
const ARROW_DOWN = "\x1b[B";
const ARROW_UP = "\x1b[A";
/** Long enough for Ink to tell a lone Esc from the start of an escape sequence and repaint. */
const KEY_SETTLE_MS = 120;

test("ctrl+x runs the highlighted row's action only once confirmed", async () => {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode() {
      return this;
    },
    ref() {
      return this;
    },
    unref() {
      return this;
    },
  });
  let painted = "";
  const output = Object.assign(
    new Writable({
      write(chunk: Buffer, _encoding: BufferEncoding, done: (error?: Error | null) => void) {
        painted += chunk.toString();
        done();
      },
    }),
    { isTTY: true, columns: 120, rows: 30 },
  );
  const press = async (bytes: string): Promise<string> => {
    painted = "";
    input.write(bytes);
    await Bun.sleep(KEY_SETTLE_MS);
    return painted;
  };
  const selected: string[] = [];
  let cancelled = false;
  const app = render(
    <InputProvider>
      <SearchSelect
        options={[
          { label: "Find leads", value: "resume:0", action: { label: "end goal", value: "end:0" } },
          { label: "Wedding venue", value: "resume:1" },
        ]}
        onSelect={(value) => selected.push(value)}
        onCancel={() => {
          cancelled = true;
        }}
      />
    </InputProvider>,
    {
      stdin: input as unknown as NodeJS.ReadStream,
      stdout: output as unknown as NodeJS.WriteStream,
      stderr: output as unknown as NodeJS.WriteStream,
      exitOnCtrlC: false,
      patchConsole: false,
      interactive: true,
    },
  );
  try {
    await Bun.sleep(KEY_SETTLE_MS);
    expect(painted).toContain("ctrl+x end goal");

    expect(await press(CTRL_X)).toContain('enter end goal: "Find leads"');
    await press(ESCAPE);
    expect(cancelled).toBe(false);
    expect(selected).toEqual([]);

    expect(await press(ARROW_DOWN)).not.toContain("end goal");
    expect(await press(CTRL_X)).not.toContain("end goal");

    await press(ARROW_UP);
    await press(CTRL_X);
    await press(ENTER);
    expect(selected).toEqual(["end:0"]);
  } finally {
    app.unmount();
  }
});

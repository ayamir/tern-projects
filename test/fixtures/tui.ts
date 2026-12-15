import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";

export function terminalIO(columns = 84, rows = 16) {
  const modes: boolean[] = [];
  const writes: string[] = [];
  const input = Object.assign(new PassThrough(), { isRaw: false, setRawMode(value: boolean) { this.isRaw = value; modes.push(value); } });
  const output = Object.assign(new PassThrough(), { columns, rows });
  output.on("data", (part: Buffer) => writes.push(part.toString()));
  return {
    input, output, modes, writes,
    send: (text: string) => input.write(text),
    screen: () => stripVTControlCharacters(writes.at(-1) ?? ""),
    resize(width: number, height: number) {
      output.columns = width;
      output.rows = height;
      output.emit("resize");
    },
  };
}

export const settleTTY = () => new Promise<void>((resolve) => setImmediate(resolve));

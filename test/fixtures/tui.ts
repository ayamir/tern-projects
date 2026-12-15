import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { displayWidth, graphemes } from "../../orchestrator/frontends/tui-format.ts";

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
    // The conversation draws changed rows with absolute cursor addressing.
    viewport() {
      const cells: string[][] = [];
      let row = 0, column = 0;
      for (const frame of writes) {
        for (const [token, parameters, command] of frame.matchAll(/\x1b\[([\x20-\x3f]*)([\x40-\x7e])|[^\x1b]+/gu)) {
          if (command === "H") {
            const [y = "1", x = "1"] = parameters.split(";");
            row = Number(y) - 1;
            column = Number(x) - 1;
          } else if (command === "J" && parameters === "2") cells.length = 0;
          else if (command === "K") cells[row]?.splice(column);
          else if (command === undefined) {
            const line = cells[row] ??= [];
            for (const { segment } of graphemes(token)) {
              const width = displayWidth(segment);
              line[column] = segment;
              for (let cell = 1; cell < width; cell++) line[column + cell] = "";
              column += width;
            }
          }
        }
      }
      const lines = Array.from({ length: output.rows }, (_, index) => cells[index]?.join("") ?? "");
      return { lines, text: lines.join("\r\n"), caret: [row, column] };
    },
    resize(width: number, height: number) {
      output.columns = width;
      output.rows = height;
      output.emit("resize");
    },
  };
}

export const settleTTY = () => new Promise<void>((resolve) => setImmediate(resolve));

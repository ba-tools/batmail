// Reads and writes an env file (KEY=value lines) the way both of its readers
// agree on: Docker Compose and Node's --env-file. Where they differ, the line
// is refused, naming the setting but never its value:
// - '...' is literal for both; "..." too, as long as it holds no $, \ or ".
// - Unquoted, Compose keeps a # unless a space comes before it, while Node
//   ends the value at any #; Compose also expands $. So an unquoted value may
//   have a " # comment" after it, but no other # and no $.

export class UnsupportedSettingSyntaxError extends Error {
  constructor(name: string, reason: string) {
    super(`${name}: ${reason}. Use a plain value, or quote it in '...' or "..." without $, \\ or a quote inside`);
    this.name = "UnsupportedSettingSyntaxError";
  }
}

export function parseEnvFile(contents: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!match) continue;
    values.set(match[1], parseValue(match[1], match[2]));
  }
  return values;
}

function parseValue(name: string, raw: string): string {
  const text = raw.trim();
  const quote = text[0];
  if (quote === "'" || quote === '"') {
    const end = text.indexOf(quote, 1);
    if (end === -1) throw new UnsupportedSettingSyntaxError(name, "the quote is not closed");
    const value = text.slice(1, end);
    const rest = text.slice(end + 1).trim();
    if (rest && !rest.startsWith("#")) {
      throw new UnsupportedSettingSyntaxError(name, "text follows the closing quote");
    }
    if (quote === '"' && /[$\\]/.test(value)) {
      throw new UnsupportedSettingSyntaxError(name, "a double-quoted value holds $ or \\");
    }
    return value;
  }
  // "KEY= # note": the space came before the #, so both read it as empty.
  if (text.startsWith("#")) {
    if (raw.startsWith("#")) throw new UnsupportedSettingSyntaxError(name, "an unquoted value holds #");
    return "";
  }
  const comment = text.search(/\s#/);
  const value = (comment === -1 ? text : text.slice(0, comment)).trim();
  if (value.includes("#")) throw new UnsupportedSettingSyntaxError(name, "an unquoted value holds #");
  if (value.includes("$")) throw new UnsupportedSettingSyntaxError(name, "an unquoted value holds $");
  if (/['"]/.test(value)) throw new UnsupportedSettingSyntaxError(name, "an unquoted value holds a quote");
  return value;
}

/** Sets each setting in place where its line exists, and appends the rest. */
export function writeEnvFile(original: string, settings: Map<string, string>) {
  const pending = new Map(settings);
  const output: string[] = [];
  for (const line of original.replace(/\n+$/, "").split(/\r?\n/)) {
    const name = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1];
    if (name && pending.has(name)) {
      output.push(`${name}=${pending.get(name)}`);
      pending.delete(name);
      continue;
    }
    output.push(line);
  }
  for (const [name, value] of pending) output.push(`${name}=${value}`);
  return `${output.join("\n").replace(/^\n+/, "").replace(/\n+$/, "")}\n`;
}

// Edit a single block-mapping boolean without round-tripping unrelated YAML.
// Ambiguous or unsupported representations require manual review.
export function policyDocument(input: string | null) {
  const raw = input ?? "";
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(eol);
  const reject = () => { throw new Error("Unsupported or ambiguous openai.yaml policy. Review manually."); };
  let policy = -1;
  let childIndent = "";
  let field = -1;
  let value: boolean | null = null;
  let inPolicy = false;
  let children = 0;
  for (const [i, line] of lines.entries()) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    if (/^ *\t|\r|^---|^\.\.\.|^ *<<:/.test(line)) reject();
    if (!line.startsWith(" ")) {
      if (!/^[\w-]+ *:/.test(line)) reject();
      inPolicy = /^policy *:/.test(line);
      if (!inPolicy) continue;
      if (policy >= 0 || !/^policy *: *(?:#.*)?$/.test(line)) reject();
      policy = i;
    } else if (inPolicy) {
      const match = line.match(/^( +)([\w-]+) *:/);
      if (!match || (childIndent && childIndent !== match[1])) return reject();
      childIndent = match[1]!;
      children++;
      if (match[2] !== "allow_implicit_invocation") continue;
      const scalar = line.match(/^ +allow_implicit_invocation *: +(true|false)(?: +#.*| *)$/);
      if (!scalar || field >= 0) return reject();
      field = i;
      value = scalar[1] === "true";
    }
  }

  function render(next: boolean | null): string | null {
    if (next === value) return input;
    const copy = lines.slice();
    if (field >= 0 && next !== null) {
      copy[field] = lines[field]!.replace(/(: +)(true|false)/, "$1" + String(next));
    } else if (next === null) {
      copy.splice(field, 1);
      if (children === 1 && !lines[policy]!.includes("#")) copy.splice(policy, 1);
      if (!copy.join(eol).trim()) return null;
    } else {
      const entry = (childIndent || "  ") + "allow_implicit_invocation: " + next;
      if (policy < 0) return raw + (raw && !raw.endsWith(eol) ? eol : "") + "policy:" + eol + entry + eol;
      copy.splice(policy + 1, 0, entry);
    }
    return copy.join(eol);
  }
  return { value, render };
}

export const interfaceKeys = ["display_name", "short_description", "default_prompt"] as const;
export type InterfaceKey = typeof interfaceKeys[number];
export type InterfaceValues = Partial<Record<InterfaceKey, string>>;

// Preserve raw scalar spelling for undo. User-supplied values are always JSON-quoted.
export function interfaceField(text: string | null, key: InterfaceKey) {
  const raw = text ?? "";
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(eol);
  let section = -1, index = -1, count = 0;
  let inside = false, indent = "", prefix = "", suffix = "";
  let value: string | null = null;
  function reject(): never { throw new Error("Ambiguous YAML interface field: " + key); }
  for (const [i, line] of lines.entries()) {
    if (/^\s*(#|$)/.test(line)) continue;
    if (!line.startsWith(" ")) {
      inside = /^interface *:/.test(line);
      if (!inside) continue;
      if (section !== -1 || !/^interface *: *(?:#.*)?$/.test(line)) reject();
      section = i;
      continue;
    }
    if (!inside) continue;
    const item = line.match(/^( +)([\w-]+)( *: *)(.*)$/);
    if (!item || (indent && item[1] !== indent)) reject();
    indent = item[1]!;
    count++;
    if (item[2] !== key) continue;
    if (index !== -1) reject();
    const match = item[4]!.match(/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^"'!&*|>{[\s#][^#]*?)( *(?:#.*)?)$/);
    if (!match) reject();
    index = i;
    prefix = indent + key + item[3];
    value = match[1]!;
    suffix = match[2]!;
  }
  function render(next: string | null) {
    if (value === next) return text;
    if (next === null) {
      lines.splice(index, 1);
      if (count === 1 && !lines[section]!.includes("#")) lines.splice(section, 1);
      if (!lines.join(eol).trim()) return null;
    } else if (index !== -1) {
      lines[index] = prefix + next + suffix;
    } else {
      const entry = (indent || "  ") + key + ": " + next;
      if (section < 0) return raw + (raw && !raw.endsWith(eol) ? eol : "") + "interface:" + eol + entry + eol;
      lines.splice(section + 1, 0, entry);
    }
    return lines.join(eol);
  }
  return { value, render };
}

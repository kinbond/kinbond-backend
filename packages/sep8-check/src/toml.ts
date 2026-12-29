// Just enough of SEP-1 stellar.toml to find a regulated asset's approval server.

export interface TomlCurrency {
  code?: string;
  issuer?: string;
  regulated?: boolean;
  approval_server?: string;
}

export interface TomlInfo {
  networkPassphrase?: string;
  currencies: TomlCurrency[];
}

/** Reads top-level NETWORK_PASSPHRASE and the [[CURRENCIES]] tables; ignores the rest. */
export function parseToml(text: string): TomlInfo {
  const info: TomlInfo = { currencies: [] };
  let section = "";
  let current: TomlCurrency | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s+|\s+$/g, "");
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      section = line;
      current = line === "[[CURRENCIES]]" ? {} : null;
      if (current) info.currencies.push(current);
      continue;
    }
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(line);
    if (!m) continue;
    const [, key, rawValue] = m as unknown as [string, string, string];
    const value = parseValue(rawValue);
    if (section === "" && key === "NETWORK_PASSPHRASE" && typeof value === "string") {
      info.networkPassphrase = value;
    } else if (current && (key === "code" || key === "issuer" || key === "approval_server") && typeof value === "string") {
      current[key] = value;
    } else if (current && key === "regulated" && typeof value === "boolean") {
      current.regulated = value;
    }
  }
  return info;
}

function parseValue(v: string): string | boolean | undefined {
  const s = v.replace(/\s+#.*$/, "");
  if (s === "true") return true;
  if (s === "false") return false;
  if (s.startsWith('"')) {
    try {
      return JSON.parse(s.slice(0, s.lastIndexOf('"') + 1)) as string;
    } catch {
      return undefined;
    }
  }
  if (s.startsWith("'")) return s.slice(1, s.indexOf("'", 1));
  return undefined;
}

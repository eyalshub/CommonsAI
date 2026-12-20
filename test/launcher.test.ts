import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (f: string) => readFileSync(new URL(`../scripts/${f}`, import.meta.url), "utf8");
const code = (f: string) => read(f).split(/\r?\n/).filter((l) => !l.trim().startsWith("#")).join("\n");

describe("launcher scripts (static)", () => {
  it("launch.ps1 docker use is allowlisted: docker info and the one compose line", () => {
    const c = code("launch.ps1");
    const calls = [...c.matchAll(/&\s*docker\s+(\S+)[^\n]*/gi)];
    const compose = calls.filter((m) => m[1] === "compose");
    expect(compose).toHaveLength(1);
    expect(compose[0][0]).toContain("up -d --no-build --no-recreate searxng extract tts");
    expect(calls.filter((m) => m[1] !== "compose" && m[1] !== "info")).toEqual([]);
    expect(c.match(/docker\s+compose/gi)).toHaveLength(1);
  });

  it("launch.ps1 docker lines carry no destructive word, and Open WebUI is never named", () => {
    const c = code("launch.ps1");
    for (const l of c.split("\n").filter((l) => /docker/i.test(l))) {
      const t = l.replace(/--no-build/g, "").replace(/--no-recreate/g, "");
      expect(t, l).not.toMatch(/\b(down|stop|rm|restart|build|kill|prune|pull|run|exec|create)\b|recreate|docker-compose(?!\.yml)/i);
    }
    expect(c).not.toMatch(/open-webui|owui/i);
  });

  it("launch.ps1 only uses the dashboard url in the four allowed lines", () => {
    const allowed = [
      /^\$url = & node --env-file=\.env src\\cli\.ts dashboard 2>\$null \| Select-Object -Last 1$/,
      /^if \(\$url -notmatch '[^']+'\) \{$/,
      /^Start-Process msedge -ArgumentList "--app=\$url" -ErrorAction Stop$/,
      /^try \{ Start-Process \$url -ErrorAction Stop \} catch \{ Log "app: the default browser did not open" \}$/,
    ];
    // any spelling of the variable: $url, $URL, ${url}
    const lines = code("launch.ps1").split("\n").map((l) => l.trim()).filter((l) => /\$\{?url\b/i.test(l));
    expect(lines).toHaveLength(4);
    for (const l of lines) expect(allowed.some((r) => r.test(l)), l).toBe(true);
  });

  it("the url check catches $URL and ${url} too", () => {
    const uses = (l: string) => /\$\{?url\b/i.test(l);
    expect(["$URL", "${url}", "x $Url y", "$url"].every(uses)).toBe(true);
    expect(uses("$urlish")).toBe(false);
  });

  it("launch.ps1 docker info and compose run with a time limit, and compose's stderr is logged", () => {
    const c = code("launch.ps1");
    for (const l of c.split("\n").filter((l) => /&\s*docker\s/i.test(l))) expect(l, l).toMatch(/\{ param\(\$repo\)/); // only inside a limited job
    expect(c).toMatch(/Invoke-Limited \{[^\n]*docker compose[^\n]*\} 120/);
    expect(c).toMatch(/Invoke-Limited \{[^\n]*docker info[^\n]*\} 20/);
    expect(c).toContain("helpers: compose said:");
  });

  it.skipIf(!existsSync(new URL("../docs/modules/launcher.md", import.meta.url)))("launcher.md quotes the url pattern with its dots and question mark escaped, as launch.ps1 has it", () => {
    const md = readFileSync(new URL("../docs/modules/launcher.md", import.meta.url), "utf8");
    const pattern = /-notmatch '([^']+)'/.exec(code("launch.ps1"))![1]!;
    expect(md).toContain(`\`${pattern}\``);
  });

  it("launch.ps1 finds Edge through Start-Process (App Paths), not Get-Command (PATH only)", () => {
    expect(code("launch.ps1")).not.toMatch(/Get-Command msedge/i);
  });

  it("launch.ps1 skips docker when the three helpers already answer", () => {
    expect(code("launch.ps1")).toContain('Log "helpers up"');
  });

  it("install-shortcuts.ps1 gives the shortcut an icon", () => {
    expect(code("install-shortcuts.ps1")).toMatch(/\$s\.IconLocation\s*=/);
  });

  it("install-shortcuts.ps1 launches hidden and points at launch.ps1", () => {
    const s = read("install-shortcuts.ps1");
    expect(s).toContain("-WindowStyle Hidden");
    expect(s).toContain("launch.ps1");
    expect(s).toContain("-Remove");
  });
});

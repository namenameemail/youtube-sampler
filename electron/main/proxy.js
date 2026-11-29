import { spawnSync } from "node:child_process";

const schema = "org.gnome.system.proxy";

function gnomeSettings() {
  const result = spawnSync("gsettings", ["list-recursively", schema], { encoding: "utf8", timeout: 2000 });
  if (result.status !== 0) return {};
  const settings = {};
  for (const line of result.stdout.split("\n")) {
    const [name, key, ...value] = line.split(" ");
    if (!key) continue;
    const section = name.slice(schema.length + 1);
    settings[`${section}.${key}`] = value.join(" ").replace(/^'|'$/g, "");
  }
  return settings;
}

function endpoint(settings, section, scheme) {
  const host = settings[`${section}.host`];
  const port = Number(settings[`${section}.port`]);
  return host && port ? `${scheme}://${host}:${port}` : null;
}

export function proxyArgs() {
  if (process.platform !== "linux") return [];
  const settings = gnomeSettings();
  if (settings[".mode"] !== "manual") return [];
  const url =
    endpoint(settings, "https", "http") ??
    endpoint(settings, "http", "http") ??
    endpoint(settings, "socks", "socks5");
  return url ? ["--proxy", url] : [];
}

/**
 * Installs Mesa's EGL/GLX into ./gl without root.
 *
 * Chromium's ANGLE-GL backend needs libEGL. This container ships Mesa's Vulkan
 * and GLX but not EGL, so ANGLE silently falls back to SwiftShader, which the
 * TemplateViral engine crashes. `apt-get download` plus `dpkg-deb -x` unpacks
 * the exact distro build into a local directory; nothing system-wide changes.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve("gl");
fs.mkdirSync(path.join(root, "pkg"), { recursive: true });
fs.mkdirSync(path.join(root, "lib"), { recursive: true });

const run = (cmd, args, options = {}) => {
  const result = spawnSync(cmd, args, { encoding: "utf8", ...options });
  return { ok: result.status === 0, out: `${result.stdout ?? ""}${result.stderr ?? ""}`.trim(), status: result.status };
};

const packages = ["libegl-mesa0", "libgl1-mesa-dri", "libglx-mesa0", "libglapi-mesa", "libgbm1"];
const report = { steps: [], libs: [], ok: false };

for (const name of packages) {
  const download = run("apt-get", ["download", name], { cwd: path.join(root, "pkg") });
  report.steps.push({ name, download: download.ok, out: download.out.split("\n").slice(-2).join(" ") });
}

for (const file of fs.readdirSync(path.join(root, "pkg")).filter((f) => f.endsWith(".deb"))) {
  const extract = run("dpkg-deb", ["-x", path.join(root, "pkg", file), path.join(root, "extract")]);
  report.steps.push({ name: file, extract: extract.ok, out: extract.out.slice(0, 200) });
}

// Copy every shared object into one flat directory, then point the SONAMEs at it.
const walk = (dir, depth = 0) => {
  if (depth > 6) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, depth + 1);
    else if (/\.so(\.[\d.]+)?$/.test(entry.name)) {
      fs.copyFileSync(full, path.join(root, "lib", entry.name));
      report.libs.push(entry.name);
    }
  }
};
try {
  walk(path.join(root, "extract"));
} catch (error) {
  report.steps.push({ name: "walk", error: String(error?.message ?? error) });
}

// SONAME aliases Chrome looks for.
const aliases = [
  ["libEGL_mesa.so.0", "libEGL.so.1"],
  ["libGLX_mesa.so.0", "libGLX.so.0"],
  ["libglapi.so.0", "libglapi.so.0"],
];
for (const [from, to] of aliases) {
  const source = path.join(root, "lib", from);
  const target = path.join(root, "lib", to);
  if (fs.existsSync(source) && !fs.existsSync(target)) {
    try {
      fs.symlinkSync(from, target);
    } catch {
      fs.copyFileSync(source, target);
    }
  }
}

const driDir = path.join(root, "extract", "usr", "lib", "x86_64-linux-gnu", "dri");
if (fs.existsSync(driDir)) {
  fs.mkdirSync(path.join(root, "lib", "dri"), { recursive: true });
  for (const entry of fs.readdirSync(driDir)) {
    fs.copyFileSync(path.join(driDir, entry), path.join(root, "lib", "dri", entry));
  }
}

report.ok = fs.existsSync(path.join(root, "lib", "libEGL.so.1"));
report.eglPresent = report.ok;
report.driPresent = fs.existsSync(path.join(root, "lib", "dri", "swrast_dri.so"));
fs.mkdirSync("data", { recursive: true });
fs.writeFileSync("data/setup-gl.json", JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ok: report.ok, dri: report.driPresent, libs: report.libs.length }));

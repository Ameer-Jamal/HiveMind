import { copyFileSync, mkdirSync } from "node:fs";

mkdirSync("public", { recursive: true });
copyFileSync("../../docs/assets/hivemind.jpeg", "public/brand.jpeg");
for (const id of ["claude", "codex", "cursor"]) {
  copyFileSync(
    "node_modules/@lobehub/icons-static-svg/icons/" + id + ".svg",
    "public/" + id + ".svg",
  );
}
for (const font of ["geist-sans/Geist", "geist-mono/GeistMono"]) {
  copyFileSync(
    "node_modules/geist/dist/fonts/" + font + "-Variable.woff2",
    "public/" + font.split("/")[1] + ".woff2",
  );
}

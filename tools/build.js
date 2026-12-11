"use strict";
// Builds the web app page from the one BuildKeep source file (app/plantkeep.html):
//   public/app.html   the page the server sends to signed-in users
// BuildKeep is online only: there is no downloadable copy of the app.
// Run it after changing app/plantkeep.html:  node tools/build.js
const fs = require("node:fs");
const path = require("node:path");
const root = path.join(__dirname, "..");
let src = fs.readFileSync(path.join(root, "app", "plantkeep.html"), "utf8");
// /*@include file*/ pastes a source file in; /*@json NAME file*/ pastes a data file as a constant.
src = src.replace(/\/\*@include ([\w./-]+)\*\//g, (m, f) => fs.readFileSync(path.join(root, f), "utf8"));
src = src.replace(/\/\*@json (\w+) ([\w./-]+)\*\//g, (m, n, f) => `const ${n} = ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, f), "utf8")))};`);
if(!src.startsWith("<title>") || src.split("</style>").length !== 2) throw new Error("app/plantkeep.html doesn't look like the BuildKeep source");
src = src.replace(/\/\*@jsondir (\w+) ([\w./-]+)\*\//g, (m, n, d) => {
  const o = {}; for(const f of fs.readdirSync(path.join(root, d)).sort()) if(f.endsWith(".json")) o[f.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(root, d, f), "utf8"));
  return `const ${n} = ${JSON.stringify(o)};`;
});
const body = src.replace("</style>\n", "</style>\n</head>\n<body>\n").trimEnd() + "\n</body>\n</html>\n";
const common = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="description" content="BuildKeep: preventive maintenance for maintenance engineers and facility teams.">
`;
const web = common + `<meta name="theme-color" content="#16323A">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon-192.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="BuildKeep">
<script>window.PLANTKEEP_WEB = {v: 1};</script>
`;
fs.writeFileSync(path.join(root, "public", "app.html"), web + body);
console.log("built public/app.html");

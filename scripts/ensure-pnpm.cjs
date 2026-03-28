const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const agent = process.env.npm_config_user_agent || "";

for (const fileName of ["package-lock.json", "yarn.lock"]) {
  const filePath = path.join(root, fileName);
  if (fs.existsSync(filePath)) {
    fs.rmSync(filePath, { force: true });
  }
}

if (!agent.startsWith("pnpm/")) {
  console.error("Use pnpm instead");
  process.exit(1);
}

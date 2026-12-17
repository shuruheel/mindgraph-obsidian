// The Obsidian community directory's checks (eslint-plugin-obsidianmd's
// recommended config), so a release passes its automated review.
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  // Tests are left out, as the directory's scanner leaves them out.
  globalIgnores(["node_modules", "dist", "main.js", "esbuild.config.mjs", "scripts", "test", "**/*.test.ts"]),
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["eslint.config.*", "vitest.config.ts"],
        },
      },
    },
  },
]);

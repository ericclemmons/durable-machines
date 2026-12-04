// The few Node APIs `versions-cli.ts` uses. It runs in Node (`pnpm check:versions`), never in a
// Worker; the package's types stay Workers-only, so @types/node isn't loaded for one script.
declare module "node:child_process" {
  export function execFileSync(file: string, args: string[], options: { cwd?: string; encoding: "utf8"; stdio?: unknown }): string;
}
declare module "node:fs" {
  export function existsSync(path: string): boolean;
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function writeFileSync(path: string, data: string): void;
}
declare module "node:path" {
  export function basename(path: string): string;
  export function dirname(path: string): string;
}
declare module "node:url" {
  export function fileURLToPath(url: URL | string): string;
}

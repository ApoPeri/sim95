declare module "virtual:scenario-library" {
  /** Scenario file name → file text, from examples/ (see vite.config.ts). */
  const files: Readonly<Record<string, string>>;
  export default files;
}

declare module "virtual:scenario-library" {
  /** Scenario file name → the scenario's name, from examples/ (see vite.config.ts). */
  const names: Readonly<Record<string, string>>;
  export default names;
}

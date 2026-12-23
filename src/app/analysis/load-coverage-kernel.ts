// The WebAssembly coverage kernel, fetched once per worker; undefined when it cannot load.
import type { CoverageVisibilityKernel } from "../../core/access/coverage-kernel.ts";
import { instantiateCoverageVisibilityKernel } from "../../wasm/coverage-visibility-kernel.ts";
import coverageKernelUrl from "../../wasm/build/coverage-visibility.wasm?url";

let coverageKernel: Promise<CoverageVisibilityKernel | undefined> | undefined;

export function loadCoverageKernel(): Promise<CoverageVisibilityKernel | undefined> {
  coverageKernel ??= fetch(coverageKernelUrl)
    .then(response => {
      if (!response.ok) throw new Error(`coverage kernel request failed with HTTP ${response.status}`);
      return response.arrayBuffer();
    })
    .then(instantiateCoverageVisibilityKernel)
    .catch(() => undefined);
  return coverageKernel;
}

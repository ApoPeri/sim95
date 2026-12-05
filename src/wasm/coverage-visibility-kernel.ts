import type { CoverageSampleBuffers, CoverageVisibilityKernel } from "../core/access/coverage-kernel.ts";

interface CoverageVisibilityExports {
  readonly memory: WebAssembly.Memory;
  reserve(bytes: number): number;
  evaluate(grid: number, pointCount: number, satellites: number, satelliteCount: number, sensors: number, covered: number, minimumElevationRad: number, useSensors: boolean): void;
  evaluateSwept?(grid: number, pointCount: number, satA: number, satB: number, satelliteCount: number, sensA: number, sensB: number, covered: number, minimumElevationRad: number, marginM: number): void;
  setBodyRadii?(equatorialM: number, polarM: number): void;
}

function alignTo8(bytes: number): number {
  return Math.ceil(bytes / 8) * 8;
}

function isCoverageVisibilityExports(exports: WebAssembly.Exports): exports is WebAssembly.Exports & CoverageVisibilityExports {
  return exports.memory instanceof WebAssembly.Memory && typeof exports.reserve === "function" && typeof exports.evaluate === "function";
}

class WasmCoverageVisibilityKernel implements CoverageVisibilityKernel {
  readonly name = "wasm";
  private pointCount = 0;
  private gridBytes = 0;
  private base = 0;
  private readonly exports: CoverageVisibilityExports;

  constructor(exports: CoverageVisibilityExports) {
    this.exports = exports;
  }

  private reserve(bytes: number): number {
    const base = this.exports.reserve(bytes);
    if (base === 0) throw new RangeError("coverage kernel could not reserve WebAssembly memory");
    return base;
  }

  get setBodyRadii(): ((equatorialM: number, polarM: number) => void) | undefined {
    const set = this.exports.setBodyRadii;
    return set ? (equatorialM, polarM) => set(equatorialM, polarM) : undefined;
  }

  prepareGrid(points: Float64Array, pointCount: number): void {
    this.pointCount = pointCount;
    this.gridBytes = points.byteLength;
    this.base = this.reserve(this.gridBytes);
    new Float64Array(this.exports.memory.buffer, this.base, points.length).set(points);
  }

  evaluate(sample: CoverageSampleBuffers, minimumElevationRad: number, useSensors: boolean, covered: Uint8Array): void {
    if (covered.length !== this.pointCount) throw new RangeError("covered buffer length must equal the prepared grid point count");
    const satellitesOffset = this.base + this.gridBytes;
    const sensorsOffset = satellitesOffset + alignTo8(sample.satellites.byteLength);
    const coveredOffset = sensorsOffset + alignTo8(sample.sensors.byteLength);
    this.reserve(coveredOffset - this.base + this.pointCount);
    const buffer = this.exports.memory.buffer;
    new Float64Array(buffer, satellitesOffset, sample.satellites.length).set(sample.satellites);
    new Float64Array(buffer, sensorsOffset, sample.sensors.length).set(sample.sensors);
    this.exports.evaluate(this.base, this.pointCount, satellitesOffset, sample.satelliteCount, sensorsOffset, coveredOffset, minimumElevationRad, useSensors);
    covered.set(new Uint8Array(this.exports.memory.buffer, coveredOffset, this.pointCount));
  }

  evaluateSwept(sampleA: CoverageSampleBuffers, sampleB: CoverageSampleBuffers, minimumElevationRad: number, marginM: number, covered: Uint8Array): void {
    if (!this.exports.evaluateSwept) throw new TypeError("coverage kernel module has no swept evaluation; rebuild it");
    if (covered.length !== this.pointCount) throw new RangeError("covered buffer length must equal the prepared grid point count");
    if (sampleA.satelliteCount !== sampleB.satelliteCount || sampleA.sensors.length !== sampleB.sensors.length) throw new RangeError("swept samples must hold the same satellites and sensors");
    const satAOffset = this.base + this.gridBytes;
    const satBOffset = satAOffset + alignTo8(sampleA.satellites.byteLength);
    const sensAOffset = satBOffset + alignTo8(sampleB.satellites.byteLength);
    const sensBOffset = sensAOffset + alignTo8(sampleA.sensors.byteLength);
    const coveredOffset = sensBOffset + alignTo8(sampleB.sensors.byteLength);
    this.reserve(coveredOffset - this.base + this.pointCount);
    const buffer = this.exports.memory.buffer;
    new Float64Array(buffer, satAOffset, sampleA.satellites.length).set(sampleA.satellites);
    new Float64Array(buffer, satBOffset, sampleB.satellites.length).set(sampleB.satellites);
    new Float64Array(buffer, sensAOffset, sampleA.sensors.length).set(sampleA.sensors);
    new Float64Array(buffer, sensBOffset, sampleB.sensors.length).set(sampleB.sensors);
    this.exports.evaluateSwept(this.base, this.pointCount, satAOffset, satBOffset, sampleA.satelliteCount, sensAOffset, sensBOffset, coveredOffset, minimumElevationRad, marginM);
    covered.set(new Uint8Array(this.exports.memory.buffer, coveredOffset, this.pointCount));
  }
}

export async function instantiateCoverageVisibilityKernel(bytes: BufferSource): Promise<CoverageVisibilityKernel> {
  const { instance } = await WebAssembly.instantiate(bytes);
  if (!isCoverageVisibilityExports(instance.exports)) throw new TypeError("coverage kernel module is missing required exports");
  return new WasmCoverageVisibilityKernel(instance.exports);
}

import type { Vector3 } from "../types.ts";
import { finite, finiteVector, inRange, positive } from "../validation.ts";
import { magnitude } from "../vector.ts";

const speedOfLightMps = 299792458;
const boltzmannJPerK = 1.380649e-23;
const unitDirectionTolerance = 1e-12;
const qrRankToleranceFactor = 64 * Number.EPSILON;

export interface RfLinkBudgetInput {
  readonly rangeM: number;
  readonly frequencyHz: number;
  readonly transmitPowerW: number;
  readonly transmitGainDbi: number;
  readonly receiveGainDbi: number;
  readonly lossDb: number;
  readonly bandwidthHz: number;
  readonly noiseTemperatureK: number;
  readonly requiredSnrDb: number;
}

export interface RfLinkBudgetResult {
  readonly freeSpaceLossDb: number;
  readonly receivedPowerDbw: number;
  readonly noisePowerDbw: number;
  readonly snrDb: number;
  readonly marginDb: number;
}

export interface DilutionOfPrecisionResult {
  readonly hdop: number;
  readonly vdop: number;
  readonly pdop: number;
  readonly tdop: number;
  readonly gdop: number;
}

export function rfLinkBudget(input: RfLinkBudgetInput): RfLinkBudgetResult {
  positive(input.rangeM, "rangeM");
  positive(input.frequencyHz, "frequencyHz");
  positive(input.transmitPowerW, "transmitPowerW");
  finite(input.transmitGainDbi, "transmitGainDbi");
  finite(input.receiveGainDbi, "receiveGainDbi");
  inRange(input.lossDb, 0, Number.MAX_VALUE, "lossDb");
  positive(input.bandwidthHz, "bandwidthHz");
  positive(input.noiseTemperatureK, "noiseTemperatureK");
  finite(input.requiredSnrDb, "requiredSnrDb");
  const freeSpaceLossDb = 20 * (Math.log10(4 * Math.PI / speedOfLightMps) + Math.log10(input.rangeM) + Math.log10(input.frequencyHz));
  const receivedPowerDbw = 10 * Math.log10(input.transmitPowerW) + input.transmitGainDbi + input.receiveGainDbi - input.lossDb - freeSpaceLossDb;
  const noisePowerDbw = 10 * (Math.log10(boltzmannJPerK) + Math.log10(input.noiseTemperatureK) + Math.log10(input.bandwidthHz));
  const snrDb = receivedPowerDbw - noisePowerDbw;
  const marginDb = snrDb - input.requiredSnrDb;
  const result = { freeSpaceLossDb, receivedPowerDbw, noisePowerDbw, snrDb, marginDb };
  for (const [name, value] of Object.entries(result)) finite(value, name);
  return result;
}

export function nadirGsd(heightM: number, pixelPitchM: number, focalLengthM: number): number {
  positive(heightM, "heightM");
  positive(pixelPitchM, "pixelPitchM");
  positive(focalLengthM, "focalLengthM");
  let smallAngleNadirGsdM = heightM * (pixelPitchM / focalLengthM);
  if (!Number.isFinite(smallAngleNadirGsdM) || smallAngleNadirGsdM === 0) {
    smallAngleNadirGsdM = (heightM / focalLengthM) * pixelPitchM;
  }
  if (!Number.isFinite(smallAngleNadirGsdM) || smallAngleNadirGsdM === 0) {
    smallAngleNadirGsdM = (heightM * pixelPitchM) / focalLengthM;
  }
  positive(smallAngleNadirGsdM, "small-angle nadir GSD in metres");
  return smallAngleNadirGsdM;
}

export function dilutionOfPrecision(directionsEnu: readonly Vector3[]): DilutionOfPrecisionResult | null {
  for (const direction of directionsEnu) {
    finiteVector(direction, "directionsEnu LOS");
    if (Math.abs(magnitude(direction) - 1) > unitDirectionTolerance) {
      throw new RangeError(`directionsEnu LOS must be unit length within ${unitDirectionTolerance}`);
    }
  }
  const rowCount = directionsEnu.length;
  if (rowCount < 4) return null;
  const matrix = directionsEnu.map(([east, north, up]) => [-east, -north, -up, 1]);
  const parameterOrder = [0, 1, 2, 3];
  const rankTolerance = qrRankToleranceFactor * Math.max(rowCount, 4) * Math.sqrt(rowCount);
  for (let column = 0; column < 4; column += 1) {
    let pivotColumn = column;
    let pivotNorm = 0;
    for (let candidate = column; candidate < 4; candidate += 1) {
      let norm = 0;
      for (let row = column; row < rowCount; row += 1) norm = Math.hypot(norm, matrix[row]![candidate]!);
      if (norm > pivotNorm) {
        pivotNorm = norm;
        pivotColumn = candidate;
      }
    }
    if (pivotNorm <= rankTolerance) return null;
    if (pivotColumn !== column) {
      for (const row of matrix) [row[column], row[pivotColumn]] = [row[pivotColumn]!, row[column]!];
      [parameterOrder[column], parameterOrder[pivotColumn]] = [parameterOrder[pivotColumn]!, parameterOrder[column]!];
    }
    const sign = matrix[column]![column]! < 0 ? -1 : 1;
    const reflector = matrix.slice(column).map((row) => row[column]! / pivotNorm);
    reflector[0] = reflector[0]! + sign;
    let squaredNorm = 0;
    for (const value of reflector) squaredNorm += value * value;
    for (let target = column + 1; target < 4; target += 1) {
      let projection = 0;
      for (let row = column; row < rowCount; row += 1) projection += reflector[row - column]! * matrix[row]![target]!;
      const factor = 2 * projection / squaredNorm;
      for (let row = column; row < rowCount; row += 1) matrix[row]![target] = matrix[row]![target]! - factor * reflector[row - column]!;
    }
    matrix[column]![column] = -sign * pivotNorm;
    for (let row = column + 1; row < rowCount; row += 1) matrix[row]![column] = 0;
  }
  const inverseR = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 3; row >= 0; row -= 1) {
      let value = row === column ? 1 : 0;
      for (let next = row + 1; next < 4; next += 1) value -= matrix[row]![next]! * inverseR[next]![column]!;
      inverseR[row]![column] = value / matrix[row]![row]!;
    }
  }
  const standardDeviations = [0, 0, 0, 0];
  for (let row = 0; row < 4; row += 1) standardDeviations[parameterOrder[row]!] = Math.hypot(...inverseR[row]!);
  if (!standardDeviations.every(Number.isFinite)) return null;
  const [east, north, up, clock] = standardDeviations as [number, number, number, number];
  const hdop = Math.hypot(east, north);
  const vdop = up;
  const pdop = Math.hypot(hdop, vdop);
  const tdop = clock;
  const gdop = Math.hypot(pdop, tdop);
  return { hdop, vdop, pdop, tdop, gdop };
}

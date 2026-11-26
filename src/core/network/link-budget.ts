// Free-space RF link budget for network links. Each end has a radio: a satellite uses its
// constellation's `network.rf`, a ground site its own `rf`. A link from A to B uses A's
// transmitter (power, frequency, antenna, losses, data rate, required Eb/N0) and B's
// receiver (antenna gain, system noise temperature). Links carry commands both ways, so a
// link's budget is its weaker direction. An end without a radio is taken to have the same
// antenna and noise temperature as the other end.
import type { GroundRadio, LinkRf, Mission } from "../types.ts";
import { inRange, positive } from "../validation.ts";

const SPEED_OF_LIGHT_MPS = 299_792_458;
const BOLTZMANN_DBW_PER_K_HZ = -228.6;

export interface LinkBudget {
  readonly fromId: string;
  readonly toId: string;
  readonly freeSpaceLossDb: number;
  readonly carrierToNoiseDbHz: number;
  readonly ebN0Db: number;
  /** Eb/N0 above the required value at the transmitter's data rate. */
  readonly marginDb: number;
  /** Highest data rate that still meets the required Eb/N0. */
  readonly maxDataRateBps: number;
}

export function validateLinkRf(rf: LinkRf): void {
  if (!rf || typeof rf !== "object") throw new RangeError("network.rf must be an object");
  inRange(rf.frequencyHz, 1e6, 1e15, "network.rf.frequencyHz");
  positive(rf.transmitPowerW, "network.rf.transmitPowerW");
  validateGroundRadio(rf, "network.rf");
  positive(rf.dataRateBps, "network.rf.dataRateBps");
  inRange(rf.requiredEbN0Db, -20, 50, "network.rf.requiredEbN0Db");
  if (rf.otherLossesDb !== undefined) inRange(rf.otherLossesDb, 0, 200, "network.rf.otherLossesDb");
}

export function validateGroundRadio(rf: GroundRadio, name = "station rf"): void {
  if (!rf || typeof rf !== "object") throw new RangeError(`${name} must be an object`);
  inRange(rf.antennaGainDbi, -50, 100, `${name}.antennaGainDbi`);
  positive(rf.systemNoiseTemperatureK, `${name}.systemNoiseTemperatureK`);
}

/** One direction: `transmitter` to a receiver with `receiver`'s antenna and noise temperature. */
export function computeLinkBudget(transmitter: LinkRf, receiver: GroundRadio, rangeM: number): Omit<LinkBudget, "fromId" | "toId"> {
  const freeSpaceLossDb = 20 * Math.log10(4 * Math.PI * Math.max(rangeM, 1) * transmitter.frequencyHz / SPEED_OF_LIGHT_MPS);
  const eirpDbw = 10 * Math.log10(transmitter.transmitPowerW) + transmitter.antennaGainDbi;
  const carrierToNoiseDbHz = eirpDbw - freeSpaceLossDb - (transmitter.otherLossesDb ?? 0) + receiver.antennaGainDbi - 10 * Math.log10(receiver.systemNoiseTemperatureK) - BOLTZMANN_DBW_PER_K_HZ;
  const ebN0Db = carrierToNoiseDbHz - 10 * Math.log10(transmitter.dataRateBps);
  return { freeSpaceLossDb, carrierToNoiseDbHz, ebN0Db, marginDb: ebN0Db - transmitter.requiredEbN0Db, maxDataRateBps: 10 ** ((carrierToNoiseDbHz - transmitter.requiredEbN0Db) / 10) };
}

export function nodeRadio(mission: Mission, id: string): { readonly transmitter?: LinkRf; readonly receiver?: GroundRadio } {
  const satellite = mission.satellites.find(item => item.id === id);
  if (satellite) {
    const rf = satellite.groupId ? mission.groups.find(group => group.id === satellite.groupId)?.network?.rf : undefined;
    return rf ? { transmitter: rf, receiver: rf } : {};
  }
  const rf = mission.stations.find(item => item.id === id)?.rf;
  return rf ? { receiver: rf } : {};
}

/** The weaker direction of the link between two network nodes, or null when neither end transmits. */
export function linkBudget(mission: Mission, firstId: string, secondId: string, rangeM: number): LinkBudget | null {
  const first = nodeRadio(mission, firstId), second = nodeRadio(mission, secondId);
  let worst: LinkBudget | null = null;
  for (const [fromId, toId, from, to] of [[firstId, secondId, first, second], [secondId, firstId, second, first]] as const) {
    if (!from.transmitter) continue;
    const budget = { fromId, toId, ...computeLinkBudget(from.transmitter, to.receiver ?? from.transmitter, rangeM) };
    if (!worst || budget.marginDb < worst.marginDb) worst = budget;
  }
  return worst;
}

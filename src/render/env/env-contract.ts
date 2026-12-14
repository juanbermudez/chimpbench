import type { Vector3, Vector4 } from 'three'
import type { PoseSnapshot, PosedProxy } from './camera-rules'

export type SurfaceKind = 0 | 1 | 2 | 3 | 4
export interface ContactSurface {
  y: number
  nx: number
  ny: number
  nz: number
  kind: SurfaceKind
  objectId: number
  waterY: number
  solidY: number
}
export interface GroundQueries {
  contactSurface(x: number, z: number, out: ContactSurface): boolean
  puddleDepth(x: number, z: number): number
}
export interface LimbInfo {
  ax: number
  ay: number
  az: number
  radius: number
  bx: number
  by: number
  bz: number
  lobeRadius: number
  u: number
  tipRadius: number
  objSlot: number
  limbIndex: number
}
export interface WoodQueries {
  trunkAt(treeId: number, y: number, out: Vector4, angle?: number): boolean
  branchAnchor(treeId: number, seed: number, top: Vector3, axisRadius?: Vector4, center?: Vector3): boolean
  limbInfo(treeId: number, seed: number, out: LimbInfo): boolean
  branchOffset(treeId: number, seed: number, out: Vector3, u?: number,
               previous?: boolean, tangentDelta?: Vector3): boolean
}
export interface KineticProxy extends PosedProxy {
  readonly points: Float64Array
  readonly vx: number
  readonly vy: number
  readonly vz: number
  readonly massKg: number
  readonly limbContactMask: number
  readonly eventFlags: number
  readonly branchSeed: number
  readonly branchU: number
  readonly releaseVX: number
  readonly releaseVY: number
  readonly releaseVZ: number
  readonly eventSerial: number
}
export interface PackedRows {
  readonly data: Float32Array
  readonly count: number
}
export interface KineticSnapshot extends PoseSnapshot {
  readonly rows: readonly KineticProxy[]
  readonly wakes: PackedRows
  readonly water: PackedRows
  readonly bursts: PackedRows
}
export interface SupportLoads {
  readonly serial: number
  readonly count: number
  readonly ids: Int32Array
  readonly values: Float32Array
}
export interface VineAnchors {
  serial: number
  count: number
  readonly ids: Int32Array
  readonly ends: Float32Array
}
export interface FruitEvents {
  count: number
  readonly data: Float32Array
}
export interface DynamicsQueries {
  vineAnchors(out: VineAnchors): void
  fruitDrops(out: FruitEvents): void
  fruitSettled(fruitId: number, x: number, y: number, z: number): void
}
export const MAX_ACTORS = 160, MAX_WAKES = 64, MAX_WATER = 32, MAX_BURSTS = 16;
export const MAX_VINES = 32, MAX_FRUIT_DROPS = 64, EVENT_FLOATS = 8;

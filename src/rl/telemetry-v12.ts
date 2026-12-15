import type { Action, Candidate, Chimp, World } from '../types';
import { candidateMeta, V } from '../sim/candidates';
import { maternalKin } from '../sim/hierarchy';
import { paramsOf } from '../sim/params';
import { index, isTreeId, ix, TICK_HOURS } from '../sim/state';
import { computeEnergyPhysics, isInArborealNest } from './reward';

// Read-only Tier-C 6-domain behavioral & group-ecology telemetry dashboard for ChimpBench v12 (§5.2).
// Strictly read-only: NEVER mutates `world` or `world.rng`, and NEVER feeds back into rewards, critic, or promotion.

export interface WorldTelemetryV12 {
  foraging: {
    fruitShareTotal: number;
    fruitShareDrupe: number;
    fruitShareFig: number;
    fallbackShare: number;
    meanDistinctTreesPerChimpDay: number;
    meanRevisitIntervalH: number;
    repeatTreeVisits: number;
    dawnPreSunriseFruitShare: number;
    meanRelReserve: number;
    meanFastBufferDays: number;
    meanGutFill: number;
    meanGutDensityKcalG: number;
    meanHindFill: number;
    nightArborealNestShare: number;
    nightGroundRestShare: number;
    drinkEventsPerChimpDay: number;
  };
  social: {
    meanPartySizeAll: number;
    meanPartySizeAdultMale: number;
    meanPartySizeAdultFemale: number;
    meanPartyAdultMales: number;
    shareTicksMalesGe3: number;
    femaleSolitaryShare: number;
    fissionFusionTransitionsPerChimpDay: number;
    groomShareBySex: { male: number; female: number };
    groomReciprocityCorr: number;
    pantGruntsPerDay: number;
    pantGruntTop3MaleShare: number;
    displaysPerMaleDay: number;
    contactAggressionShare: number;
    reconciliationsCount: number;
    consolationsCount: number;
    pantHootsPerMaleHour: number;
    callerJoinsCount: number;
    meanAffiliation: number;
    meanStress: number;
  };
  territorial: {
    patrolBoutsStarted: number;
    patrolsPerCommunityWeek: number;
    patrolMeanAdultMales: number;
    patrolMeanDurationMin: number;
    patrolIncursionShare: number;
    patrolBorderCallRate: number;
    coreCallRate: number;
    igeVisualCount: number;
    igeAuditoryOnlyCount: number;
    igeSmallPartyRetreatRate: number;
    igeLargePartyApproachRate: number;
    intergroupAggressionCount: number;
    intergroupKillingsCount: number;
  };
  hunting: {
    colobusEncounters: number;
    huntsInitiated: number;
    huntsPerCommunityWeek: number;
    huntAttemptPerEncounter: number;
    huntSuccessRate: number;
    totalCaptures: number;
    meanHuntersPerHunt: number;
    meatShareEvents: number;
    meatBegEvents: number;
    meatEatersPerCapture: number;
  };
  matingAndRepro: {
    swollenParousFemaleDays: number;
    copulationsTotal: number;
    copulationsPerSwollenDay: number;
    mateGuardHours: number;
    consortHours: number;
    maleMeanArousalSwollenDay: number;
    maleMeanArousalNoSwollenDay: number;
    maleForageShareSwollenDay: number;
    maleForageShareNoSwollenDay: number;
    lactatingMeanDailyKm: number;
    adultMaleMeanDailyKm: number;
    lactatingMeanStress: number;
  };
  ontogeny: {
    unweanedInfantCount: number;
    infantSuckleShareDay: number;
    infantSolidForageShareDay: number;
    infantNightNurseBouts: number;
    infantMeanDistToMotherM: number;
    infantShareWithin5mMother: number;
    motherGroomOwnInfantShare: number;
    juvenilePlayShareDay: number;
    juvenileForageShareDay: number;
    observationalForageEvents: number;
  };
}

const r4 = (v: number) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : 0);
const safeDiv = (num: number, den: number, fallback = 0) => (den > 0 ? num / den : fallback);

interface PatrolEpisode {
  startH: number;
  lastH: number;
  adultMales: Set<number>;
  incursion: boolean;
}

export class TelemetryV12Accumulator {
  // Domain 1: Foraging
  private dayForageTicks = 0;
  private dayDrupeTicks = 0;
  private dayFigTicks = 0;
  private dayFallbackTicks = 0;
  private distinctTreesByChimp = new Map<number, Set<number>>();
  private activeTreeByChimp = new Map<number, number>();
  private lastTreeLeftH = new Map<string, number>();
  private revisitIntervalSumH = 0;
  private repeatTreeVisits = 0;
  private dawnDepartures = 0;
  private dawnFruitDepartures = 0;
  private relReserveSum = 0;
  private fastBufSum = 0;
  private gutFillSum = 0;
  private gutDensitySum = 0;
  private gutDensityCount = 0;
  private hindFillSum = 0;
  private bodySampleCount = 0;
  private nightTicks = 0;
  private nightArborealNestTicks = 0;
  private nightGroundRestTicks = 0;
  private drinkEvents = 0;
  private prevAction = new Map<number, Action>();

  // Domain 2: Social
  private dayAllPartySum = 0;
  private dayAllPartyCount = 0;
  private dayMalePartySum = 0;
  private dayMalePartyCount = 0;
  private dayFemalePartySum = 0;
  private dayFemalePartyCount = 0;
  private dayOwnMalesSum = 0;
  private dayAdultMaleTicks = 0;
  private dayAdultMaleGe3Ticks = 0;
  private dayAdultFemaleTicks = 0;
  private dayAdultFemaleSolitaryTicks = 0;
  private prevPartyId = new Map<number, number>();
  private fissionFusionTransitions = 0;
  private dayMaleTicks = 0;
  private dayMaleGroomTicks = 0;
  private dayFemaleTicks = 0;
  private dayFemaleGroomTicks = 0;
  private directedGroomTicks = new Map<string, number>();
  private seenInteractions = new Set<number>();
  private seenCalls = new Set<number>();
  private pantGrunts = 0;
  private pantGruntTop3Male = 0;
  private maleDisplays = 0;
  private displaysAll = 0;
  private chargesAll = 0;
  private attacksAll = 0;
  private reconciliations = 0;
  private consolations = 0;
  private malePantHoots = 0;
  private callerJoinsCount = 0;
  private affilSum = 0;
  private stressSum = 0;
  private controlledTicks = 0;
  private controlledChimpIds = new Set<number>();
  private adultMaleChimpDayTicks = 0;

  // Domain 3: Territorial
  private activePatrolByParty = new Map<string, PatrolEpisode>();
  private finishedPatrols: PatrolEpisode[] = [];
  private patrolBorderCalls = 0;
  private patrolBorderTicks = 0;
  private coreCalls = 0;
  private coreTicks = 0;
  private lastIgeVisualH = new Map<number, number>();
  private lastIgeAudioH = new Map<number, number>();
  private igeVisualCount = 0;
  private igeAuditoryOnlyCount = 0;
  private igeSmallTicks = 0;
  private igeSmallRetreatTicks = 0;
  private igeLargeTicks = 0;
  private igeLargeApproachTicks = 0;
  private intergroupAggressionCount = 0;
  private killingsStart = 0;
  private killingsInitialized = false;

  // Domain 4: Hunting
  private lastPreyEncounterH = new Map<string, number>();
  private colobusEncounters = 0;
  private huntsStart = 0;
  private huntSuccessesStart = 0;
  private huntsInitialized = false;
  private huntParticipantsSum = 0;
  private huntEventsSeen = 0;
  private meatShareEvents = 0;
  private meatBegEvents = 0;
  private previousMeatGiven = new Map<number, { month: number; partners: Map<number, number> }>();
  private lastHuntSuccesses = 0;
  private captureEatersSum = 0;
  private currentCaptureEaters = new Set<number>();

  // Domain 5: Mating & Reproduction
  private swollenParousTicks = 0;
  private copulationsTotal = 0;
  private mateGuardTicks = 0;
  private consortTicks = 0;
  private maleArousalSwollenSum = 0;
  private maleArousalSwollenN = 0;
  private maleArousalNoSwollenSum = 0;
  private maleArousalNoSwollenN = 0;
  private maleDaySwollenTicks = 0;
  private maleDaySwollenForageTicks = 0;
  private maleDayNoSwollenTicks = 0;
  private maleDayNoSwollenForageTicks = 0;
  private lactatingDistM = new Map<number, number>();
  private adultMaleDistM = new Map<number, number>();
  private lactatingStressSum = 0;
  private lactatingStressN = 0;

  // Domain 6: Ontogeny
  private infantDayTicks = 0;
  private infantDaySuckleTicks = 0;
  private infantDayForageTicks = 0;
  private infantNightNurseBouts = 0;
  private infantMotherDistSum = 0;
  private infantMotherDistN = 0;
  private infantWithin5mTicks = 0;
  private motherGroomTicks = 0;
  private motherGroomOwnInfantTicks = 0;
  private juvDayTicks = 0;
  private juvDayPlayTicks = 0;
  private juvDayForageTicks = 0;
  private lastObsForageH = new Map<string, number>();
  private observationalForageEvents = 0;

  constructor(world?: World) {
    if (world) this.rememberMeatTallies(world);
  }

  private rememberMeatTallies(world: World): void {
    this.previousMeatGiven.clear();
    for (const c of world.chimps) {
      const month = ix(c).month;
      const partners = new Map<number, number>();
      for (const [id, tally] of Object.entries(month.partners)) {
        if (tally.meatGiven) partners.set(Number(id), tally.meatGiven);
      }
      this.previousMeatGiven.set(c.id, { month: month.start, partners });
    }
  }

  /** Record a chosen candidate (read-only) to count V.CALLER joins accurately. */
  recordChoice(chosen: Candidate): void {
    const meta = candidateMeta.get(chosen);
    if (chosen.action === 'travel' && (meta?.v === V.CALLER || chosen.about?.form === 'caller')) {
      this.callerJoinsCount++;
    }
  }

  /** Observe one completed simulation tick read-only. Never mutates world or world.rng. */
  observeTick(world: World, stepDistByChimp: Map<number, number>): void {
    const P = paramsOf(world);
    const idx = index(world);
    const byId = idx.byId;
    const treeById = idx.treeById;
    const daylight = world.environment.daylight;
    const isDay = daylight >= 0.1;
    const isNight = daylight <= 0.03;
    const isDawn = world.hour >= 5.5 && world.hour < 7.5;

    if (!this.killingsInitialized) {
      this.killingsStart = world.stats.killings;
      this.killingsInitialized = true;
    }
    if (!this.huntsInitialized) {
      this.huntsStart = world.stats.hunts;
      this.huntSuccessesStart = world.stats.huntSuccesses;
      this.lastHuntSuccesses = world.stats.huntSuccesses;
      this.huntsInitialized = true;
    } else if (world.stats.huntSuccesses > this.lastHuntSuccesses) {
      this.captureEatersSum += this.currentCaptureEaters.size;
      this.currentCaptureEaters.clear();
      this.lastHuntSuccesses = world.stats.huntSuccesses;
    }

    const swollenByParty = new Map<number, Chimp[]>();
    for (const c of world.chimps) {
      if (!c.alive || c.sex !== 'female' || c.swelling < 0.75) continue;
      const isParous = c.age >= P.endoParousAgeY || ix(c).amenUntil > 0;
      if (isParous) {
        this.swollenParousTicks++;
        if (c.partyId >= 0 && c.swelling >= 0.999) {
          const females = swollenByParty.get(c.partyId);
          if (females) females.push(c);
          else swollenByParty.set(c.partyId, [c]);
        }
      }
    }

    // Track patrol parties
    const seenPatrolKeys = new Set<string>();
    for (const party of world.parties) {
      if (party.kind !== 'patrol') continue;
      const key = `${party.troopId}:${party.id}`;
      seenPatrolKeys.add(key);
      let ep = this.activePatrolByParty.get(key);
      if (!ep) {
        ep = { startH: world.time, lastH: world.time, adultMales: new Set<number>(), incursion: false };
        this.activePatrolByParty.set(key, ep);
      }
      ep.lastH = world.time;
      if (party.patrolPhase === 'incursion') ep.incursion = true;
      for (const mid of party.members) {
        const m = byId.get(mid);
        if (m && m.alive && m.sex === 'male' && m.age >= 15) ep.adultMales.add(m.id);
      }
    }
    for (const [key, ep] of this.activePatrolByParty) {
      if (!seenPatrolKeys.has(key) && world.time - ep.lastH > 0.05) {
        this.finishedPatrols.push(ep);
        this.activePatrolByParty.delete(key);
      }
    }

    // Scan world.interactions (deduplicated by interaction.id)
    for (const inter of world.interactions) {
      if (this.seenInteractions.has(inter.id)) continue;
      this.seenInteractions.add(inter.id);
      const actor = byId.get(inter.actorId);
      const target = byId.get(inter.targetId);
      if (inter.kind === 'pant-grunt') {
        this.pantGrunts++;
        if (target && target.sex === 'male' && target.rankOrder >= 1 && target.rankOrder <= 3) {
          this.pantGruntTop3Male++;
        }
      } else if (inter.kind === 'display' || inter.kind === 'rain-display') {
        this.displaysAll++;
        if (actor && actor.sex === 'male' && actor.age >= 15) this.maleDisplays++;
      } else if (inter.kind === 'charge' || inter.kind === 'chase') {
        this.chargesAll++;
      } else if (inter.kind === 'fight') {
        this.attacksAll++;
        if (actor && target && actor.troopId !== target.troopId) this.intergroupAggressionCount++;
      } else if (inter.kind === 'reconcile') {
        this.reconciliations++;
      } else if (inter.kind === 'console') {
        this.consolations++;
      } else if (inter.kind === 'intergroup') {
        this.intergroupAggressionCount++;
      } else if (inter.kind === 'hunt') {
        this.huntEventsSeen++;
        this.huntParticipantsSum += Math.max(1, inter.participants.length);
      } else if (inter.kind === 'share' && actor && inter.start === world.time) {
        // A completed share can trigger a new action on the same tick. The meat tally survives that choice.
        const month = ix(actor).month;
        const prior = this.previousMeatGiven.get(actor.id);
        const given = month.partners[inter.targetId]?.meatGiven ?? 0;
        const meat = prior
          ? given > (prior.month === month.start ? prior.partners.get(inter.targetId) ?? 0 : 0)
          : actor.action === 'share' && actor.targetId === inter.targetId && ix(actor).v === V.MEAT;
        const partners = prior?.month === month.start ? prior.partners : new Map<number, number>();
        partners.set(inter.targetId, given);
        this.previousMeatGiven.set(actor.id, { month: month.start, partners });
        if (meat) {
          this.meatShareEvents++;
          this.currentCaptureEaters.add(inter.targetId);
          this.currentCaptureEaters.add(inter.actorId);
        }
      } else if (inter.kind === 'beg' && actor && inter.start === world.time) {
        if (actor.action === 'beg' && actor.targetId === inter.targetId && ix(actor).v === V.MEAT) this.meatBegEvents++;
      } else if (inter.kind === 'mate') {
        this.copulationsTotal++;
      }
    }

    // Scan world.calls (deduplicated by call.id)
    for (const call of world.calls) {
      if (this.seenCalls.has(call.id)) continue;
      this.seenCalls.add(call.id);
      const caller = byId.get(call.callerId);
      if (!caller || !caller.alive) continue;
      if (call.kind === 'pant-hoot' && caller.sex === 'male' && caller.age >= 15) {
        this.malePantHoots++;
      }
      const troop = idx.troopById.get(caller.troopId);
      const fromCenter = troop ? Math.hypot(caller.position[0] - troop.center[0], caller.position[2] - troop.center[2]) : 0;
      const onBorderOrPatrol = caller.action === 'patrol' || (!!troop && fromCenter > troop.radius * 0.8);
      if (onBorderOrPatrol) this.patrolBorderCalls++;
      else this.coreCalls++;
    }

    // Per-chimp tick telemetry
    for (const c of world.chimps) {
      if (!c.alive || c.controller !== 'model') continue;
      const x = ix(c);
      const prevAct = this.prevAction.get(c.id);
      this.prevAction.set(c.id, c.action);
      this.controlledChimpIds.add(c.id);
      this.controlledTicks++;

      const isAdultMale = c.sex === 'male' && c.age >= 15;
      const isAdultFemale = c.sex === 'female' && c.age >= 15;
      if (isAdultMale) this.adultMaleChimpDayTicks++;

      // Energy & digesta averages
      const en = computeEnergyPhysics(world, c);
      this.relReserveSum += en.relReserve;
      this.fastBufSum += en.fastBufDays;
      this.gutFillSum += en.gutFill;
      this.hindFillSum += en.hindFill;
      this.bodySampleCount++;
      if (c.stage !== 'infant' && P.energyLedger === 1 && P.ledgerDigesta === 1) {
        const dm = x.en?.dm ?? 0;
        if (dm > 1e-3) {
          this.gutDensitySum += en.gutDensity;
          this.gutDensityCount++;
        }
      }

      // Affiliation & stress
      this.affilSum += Math.max(0, Math.min(1, x.affil ?? 0));
      this.stressSum += Math.max(0, Math.min(1, c.stress));

      // Night nesting vs ground rest
      const inNest = isInArborealNest(world, c);
      if (isNight) {
        this.nightTicks++;
        if (inNest) this.nightArborealNestTicks++;
        else if (c.action === 'rest' || c.action === 'shelter') this.nightGroundRestTicks++;
        if (c.action === 'nurse' && prevAct !== 'nurse' && !x.weaned) this.infantNightNurseBouts++;
      }

      // Drinking events
      if (c.action === 'drink' && prevAct !== 'drink') this.drinkEvents++;

      // Dawn departures to fruit
      if (isDawn && prevAct === 'nest' && (c.action === 'travel' || c.action === 'forage')) {
        this.dawnDepartures++;
        if (isTreeId(c.targetId)) this.dawnFruitDepartures++;
      }

      // Tree visits & revisit intervals
      const curTree = c.action === 'forage' && isTreeId(c.targetId) ? c.targetId : -1;
      const prevTree = this.activeTreeByChimp.get(c.id) ?? -1;
      if (curTree !== prevTree) {
        if (prevTree > 0) {
          this.lastTreeLeftH.set(`${c.id}:${prevTree}`, world.time);
        }
        if (curTree > 0) {
          let set = this.distinctTreesByChimp.get(c.id);
          if (!set) { set = new Set<number>(); this.distinctTreesByChimp.set(c.id, set); }
          set.add(curTree);
          const leftAt = this.lastTreeLeftH.get(`${c.id}:${curTree}`);
          if (leftAt !== undefined && world.time - leftAt >= 1.0) {
            this.revisitIntervalSumH += (world.time - leftAt);
            this.repeatTreeVisits++;
          }
        }
        this.activeTreeByChimp.set(c.id, curTree);
      }

      // Fission-fusion party transitions
      const prevParty = this.prevPartyId.get(c.id);
      if (prevParty !== undefined && prevParty !== c.partyId && !inNest) {
        this.fissionFusionTransitions++;
      }
      this.prevPartyId.set(c.id, c.partyId);

      // Border vs core ticks for call rates
      const troop = idx.troopById.get(c.troopId);
      const fromCenter = troop ? Math.hypot(c.position[0] - troop.center[0], c.position[2] - troop.center[2]) : 0;
      const onBorderOrPatrol = c.action === 'patrol' || (!!troop && fromCenter > troop.radius * 0.8);
      if (onBorderOrPatrol) this.patrolBorderTicks++;
      else this.coreTicks++;

      // IGE detection & small/large party responses
      const heard = world.time - x.heardAt < 0.25 ? x.heardN : 0;
      if (x.strangers > 0) {
        const lastV = this.lastIgeVisualH.get(c.troopId) ?? -1e9;
        if (world.time - lastV >= 0.5) {
          this.igeVisualCount++;
          this.lastIgeVisualH.set(c.troopId, world.time);
        }
      } else if (heard > 0) {
        const lastA = this.lastIgeAudioH.get(c.troopId) ?? -1e9;
        if (world.time - lastA >= 0.5) {
          this.igeAuditoryOnlyCount++;
          this.lastIgeAudioH.set(c.troopId, world.time);
        }
      }
      if (x.strangers > 0 || heard > 0) {
        if (x.ownMales < 3) {
          this.igeSmallTicks++;
          if (c.action === 'flee' || (c.action === 'travel' && x.v === V.HOME)) this.igeSmallRetreatTicks++;
        } else {
          this.igeLargeTicks++;
          if (c.action === 'patrol' || c.action === 'charge' || c.action === 'attack' || c.action === 'call') {
            this.igeLargeApproachTicks++;
          }
        }
      }

      // Colobus encounters within 100 m
      if (isDay && world.prey.length > 0) {
        for (const prey of world.prey) {
          const d = Math.hypot(c.position[0] - prey.position[0], c.position[2] - prey.position[2]);
          if (d <= 100) {
            const k = `${c.partyId}:${prey.id}`;
            const lastE = this.lastPreyEncounterH.get(k) ?? -1e9;
            if (world.time - lastE >= 0.5) {
              this.colobusEncounters++;
              this.lastPreyEncounterH.set(k, world.time);
            }
          }
        }
      }
      if (c.carryingMeat > 0.05) this.currentCaptureEaters.add(c.id);

      // Mating guard / consort hours & distances
      if (c.action === 'guard') this.mateGuardTicks++;
      if (c.action === 'consort') this.consortTicks++;
      const stepM = stepDistByChimp.get(c.id) ?? 0;
      if (c.lactating) {
        this.lactatingDistM.set(c.id, (this.lactatingDistM.get(c.id) ?? 0) + stepM);
        this.lactatingStressSum += Math.max(0, Math.min(1, c.stress));
        this.lactatingStressN++;
      }
      if (isAdultMale) {
        this.adultMaleDistM.set(c.id, (this.adultMaleDistM.get(c.id) ?? 0) + stepM);
      }

      // Daytime metrics
      if (isDay) {
        const partySize = 1 + Math.max(0, x.visibleOwn);
        this.dayAllPartySum += partySize;
        this.dayAllPartyCount++;
        this.dayOwnMalesSum += Math.max(0, x.ownMales);

        if (c.action === 'forage') {
          this.dayForageTicks++;
          if (isTreeId(c.targetId)) {
            const tree = treeById.get(c.targetId);
            if (tree && tree.species.trim().toLowerCase().startsWith('ficus')) this.dayFigTicks++;
            else this.dayDrupeTicks++;
          } else {
            this.dayFallbackTicks++;
          }
        }

        if (c.sex === 'male') {
          this.dayMaleTicks++;
          if (c.action === 'groom') this.dayMaleGroomTicks++;
        } else {
          this.dayFemaleTicks++;
          if (c.action === 'groom') this.dayFemaleGroomTicks++;
        }

        if (c.action === 'groom' && c.targetId > 0) {
          const gk = `${c.id}->${c.targetId}`;
          this.directedGroomTicks.set(gk, (this.directedGroomTicks.get(gk) ?? 0) + 1);
          if (c.lactating) {
            this.motherGroomTicks++;
            const tgt = byId.get(c.targetId);
            if (tgt && tgt.motherId === c.id && !ix(tgt).weaned) this.motherGroomOwnInfantTicks++;
          }
        }

        if (isAdultMale) {
          this.dayAdultMaleTicks++;
          this.dayMalePartySum += partySize;
          this.dayMalePartyCount++;
          if (x.ownMales >= 3) this.dayAdultMaleGe3Ticks++;
          const hasSwollen = swollenByParty.get(c.partyId)?.some(
            f => f.troopId === c.troopId && !maternalKin(c, f),
          ) ?? false;
          const arous = Math.max(0, Math.min(1, x.arousal ?? 0));
          if (hasSwollen) {
            this.maleArousalSwollenSum += arous;
            this.maleArousalSwollenN++;
            this.maleDaySwollenTicks++;
            if (c.action === 'forage') this.maleDaySwollenForageTicks++;
          } else {
            this.maleArousalNoSwollenSum += arous;
            this.maleArousalNoSwollenN++;
            this.maleDayNoSwollenTicks++;
            if (c.action === 'forage') this.maleDayNoSwollenForageTicks++;
          }
        }

        if (isAdultFemale) {
          this.dayAdultFemaleTicks++;
          this.dayFemalePartySum += partySize;
          this.dayFemalePartyCount++;
          if (x.visibleOwn === 0) this.dayAdultFemaleSolitaryTicks++;
        }

        // Domain 6: Ontogeny
        if (!x.weaned && c.stage === 'infant') {
          this.infantDayTicks++;
          if (c.action === 'nurse') this.infantDaySuckleTicks++;
          if (c.action === 'forage') this.infantDayForageTicks++;
          if (c.motherId > 0) {
            const mom = byId.get(c.motherId);
            if (mom && mom.alive) {
              const d = Math.hypot(c.position[0] - mom.position[0], c.position[2] - mom.position[2]);
              this.infantMotherDistSum += d;
              this.infantMotherDistN++;
              if (d <= 5.0) this.infantWithin5mTicks++;
            }
          }
        }
        if (c.stage === 'juvenile') {
          this.juvDayTicks++;
          if (c.action === 'play') this.juvDayPlayTicks++;
          if (c.action === 'forage') this.juvDayForageTicks++;
        }
        if (c.age < 8) {
          const carerId = x.caretaker > 0 ? x.caretaker : c.motherId;
          if (carerId > 0 && x.seen.includes(carerId)) {
            const carer = byId.get(carerId);
            if (carer && carer.alive && carer.action === 'forage' && isTreeId(carer.targetId)) {
              const ok = `${c.id}:${carer.targetId}`;
              const lastO = this.lastObsForageH.get(ok) ?? -1e9;
              if (world.time - lastO >= 0.5) {
                this.observationalForageEvents++;
                this.lastObsForageH.set(ok, world.time);
              }
            }
          }
        }
      }
    }
  }

  private computeGroomReciprocityCorr(): number {
    const pairs = new Map<string, [number, number]>();
    for (const [k, ticks] of this.directedGroomTicks) {
      const [aStr, bStr] = k.split('->');
      const a = Number(aStr), b = Number(bStr);
      if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) continue;
      const lo = Math.min(a, b), hi = Math.max(a, b);
      const pk = `${lo}:${hi}`;
      let arr = pairs.get(pk);
      if (!arr) { arr = [0, 0]; pairs.set(pk, arr); }
      if (a < b) arr[0] += ticks;
      else arr[1] += ticks;
    }
    const xs: number[] = [], ys: number[] = [];
    for (const [g, r] of pairs.values()) {
      if (g + r <= 0) continue;
      xs.push(g);
      ys.push(r);
    }
    const n = xs.length;
    if (n < 2) return 0;
    const mx = xs.reduce((s, v) => s + v, 0) / n;
    const my = ys.reduce((s, v) => s + v, 0) / n;
    let num = 0, dx2 = 0, dy2 = 0;
    for (let i = 0; i < n; i++) {
      const dx = xs[i] - mx, dy = ys[i] - my;
      num += dx * dy;
      dx2 += dx * dx;
      dy2 += dy * dy;
    }
    const den = Math.sqrt(dx2 * dy2);
    return den > 1e-9 ? num / den : 0;
  }

  finalize(world: World, daysSimulated: number): WorldTelemetryV12 {
    const days = Math.max(1e-6, daysSimulated);
    const numCommunities = Math.max(1, world.troops.length);
    const communityWeeks = (days / 7) * numCommunities;
    const chimpDays = Math.max(1e-6, this.controlledTicks * TICK_HOURS / 24);
    const adultMaleDays = Math.max(1e-6, this.adultMaleChimpDayTicks * TICK_HOURS / 24);
    const adultMaleHours = adultMaleDays * 24;

    // Distinct trees per chimp-day
    let treeSum = 0;
    for (const set of this.distinctTreesByChimp.values()) treeSum += set.size;
    const nChimps = Math.max(1, this.controlledChimpIds.size);

    // Patrol summary (include any still-active patrol at horizon end)
    const allPatrols = [...this.finishedPatrols, ...this.activePatrolByParty.values()];
    const patrolCount = allPatrols.length;
    const patrolMalesSum = allPatrols.reduce((s, p) => s + p.adultMales.size, 0);
    const patrolDurMinSum = allPatrols.reduce((s, p) => s + Math.max(TICK_HOURS * 60, (p.lastH - p.startH) * 60), 0);
    const patrolIncursions = allPatrols.filter(p => p.incursion).length;

    const huntsInitiated = Math.max(this.huntEventsSeen, Math.max(0, world.stats.hunts - this.huntsStart));
    const totalCaptures = Math.max(0, world.stats.huntSuccesses - this.huntSuccessesStart);
    const intergroupKillingsCount = Math.max(0, world.stats.killings - this.killingsStart);

    let lactKmSum = 0;
    for (const d of this.lactatingDistM.values()) lactKmSum += d / 1000 / days;
    let maleKmSum = 0;
    for (const d of this.adultMaleDistM.values()) maleKmSum += d / 1000 / days;

    let unweanedInfantCount = 0;
    for (const c of world.chimps) {
      if (c.alive && c.stage === 'infant' && !ix(c).weaned) unweanedInfantCount++;
    }

    const swollenParousFemaleDays = this.swollenParousTicks * TICK_HOURS / 24;

    return {
      foraging: {
        fruitShareTotal: r4(safeDiv(this.dayDrupeTicks + this.dayFigTicks, this.dayForageTicks)),
        fruitShareDrupe: r4(safeDiv(this.dayDrupeTicks, this.dayForageTicks)),
        fruitShareFig: r4(safeDiv(this.dayFigTicks, this.dayForageTicks)),
        fallbackShare: r4(safeDiv(this.dayFallbackTicks, this.dayForageTicks)),
        meanDistinctTreesPerChimpDay: r4(safeDiv(treeSum, nChimps * days)),
        meanRevisitIntervalH: r4(safeDiv(this.revisitIntervalSumH, this.repeatTreeVisits)),
        repeatTreeVisits: this.repeatTreeVisits,
        dawnPreSunriseFruitShare: r4(safeDiv(this.dawnFruitDepartures, this.dawnDepartures)),
        meanRelReserve: r4(safeDiv(this.relReserveSum, this.bodySampleCount)),
        meanFastBufferDays: r4(safeDiv(this.fastBufSum, this.bodySampleCount)),
        meanGutFill: r4(safeDiv(this.gutFillSum, this.bodySampleCount)),
        meanGutDensityKcalG: r4(safeDiv(this.gutDensitySum, this.gutDensityCount, 1.80)),
        meanHindFill: r4(safeDiv(this.hindFillSum, this.bodySampleCount)),
        nightArborealNestShare: r4(safeDiv(this.nightArborealNestTicks, this.nightTicks, 1)),
        nightGroundRestShare: r4(safeDiv(this.nightGroundRestTicks, this.nightTicks, 0)),
        drinkEventsPerChimpDay: r4(safeDiv(this.drinkEvents, chimpDays)),
      },
      social: {
        meanPartySizeAll: r4(safeDiv(this.dayAllPartySum, this.dayAllPartyCount, 1)),
        meanPartySizeAdultMale: r4(safeDiv(this.dayMalePartySum, this.dayMalePartyCount, 1)),
        meanPartySizeAdultFemale: r4(safeDiv(this.dayFemalePartySum, this.dayFemalePartyCount, 1)),
        meanPartyAdultMales: r4(safeDiv(this.dayOwnMalesSum, this.dayAllPartyCount)),
        shareTicksMalesGe3: r4(safeDiv(this.dayAdultMaleGe3Ticks, this.dayAdultMaleTicks)),
        femaleSolitaryShare: r4(safeDiv(this.dayAdultFemaleSolitaryTicks, this.dayAdultFemaleTicks)),
        fissionFusionTransitionsPerChimpDay: r4(safeDiv(this.fissionFusionTransitions, chimpDays)),
        groomShareBySex: {
          male: r4(safeDiv(this.dayMaleGroomTicks, this.dayMaleTicks)),
          female: r4(safeDiv(this.dayFemaleGroomTicks, this.dayFemaleTicks)),
        },
        groomReciprocityCorr: r4(this.computeGroomReciprocityCorr()),
        pantGruntsPerDay: r4(safeDiv(this.pantGrunts, days)),
        pantGruntTop3MaleShare: r4(safeDiv(this.pantGruntTop3Male, this.pantGrunts)),
        displaysPerMaleDay: r4(safeDiv(this.maleDisplays, adultMaleDays)),
        contactAggressionShare: r4(safeDiv(this.attacksAll, this.displaysAll + this.chargesAll + this.attacksAll)),
        reconciliationsCount: this.reconciliations,
        consolationsCount: this.consolations,
        pantHootsPerMaleHour: r4(safeDiv(this.malePantHoots, adultMaleHours)),
        callerJoinsCount: this.callerJoinsCount,
        meanAffiliation: r4(safeDiv(this.affilSum, this.controlledTicks)),
        meanStress: r4(safeDiv(this.stressSum, this.controlledTicks)),
      },
      territorial: {
        patrolBoutsStarted: patrolCount,
        patrolsPerCommunityWeek: r4(safeDiv(patrolCount, communityWeeks)),
        patrolMeanAdultMales: r4(safeDiv(patrolMalesSum, patrolCount)),
        patrolMeanDurationMin: r4(safeDiv(patrolDurMinSum, patrolCount)),
        patrolIncursionShare: r4(safeDiv(patrolIncursions, patrolCount)),
        patrolBorderCallRate: r4(safeDiv(this.patrolBorderCalls, this.patrolBorderTicks * TICK_HOURS)),
        coreCallRate: r4(safeDiv(this.coreCalls, this.coreTicks * TICK_HOURS)),
        igeVisualCount: this.igeVisualCount,
        igeAuditoryOnlyCount: this.igeAuditoryOnlyCount,
        igeSmallPartyRetreatRate: r4(safeDiv(this.igeSmallRetreatTicks, this.igeSmallTicks)),
        igeLargePartyApproachRate: r4(safeDiv(this.igeLargeApproachTicks, this.igeLargeTicks)),
        intergroupAggressionCount: this.intergroupAggressionCount,
        intergroupKillingsCount,
      },
      hunting: {
        colobusEncounters: this.colobusEncounters,
        huntsInitiated,
        huntsPerCommunityWeek: r4(safeDiv(huntsInitiated, communityWeeks)),
        huntAttemptPerEncounter: r4(safeDiv(huntsInitiated, this.colobusEncounters)),
        huntSuccessRate: r4(safeDiv(totalCaptures, huntsInitiated)),
        totalCaptures,
        meanHuntersPerHunt: r4(safeDiv(this.huntParticipantsSum, this.huntEventsSeen)),
        meatShareEvents: this.meatShareEvents,
        meatBegEvents: this.meatBegEvents,
        meatEatersPerCapture: r4(safeDiv(this.captureEatersSum + this.currentCaptureEaters.size, totalCaptures)),
      },
      matingAndRepro: {
        swollenParousFemaleDays: r4(swollenParousFemaleDays),
        copulationsTotal: this.copulationsTotal,
        copulationsPerSwollenDay: r4(safeDiv(this.copulationsTotal, swollenParousFemaleDays)),
        mateGuardHours: r4(this.mateGuardTicks * TICK_HOURS),
        consortHours: r4(this.consortTicks * TICK_HOURS),
        maleMeanArousalSwollenDay: r4(safeDiv(this.maleArousalSwollenSum, this.maleArousalSwollenN)),
        maleMeanArousalNoSwollenDay: r4(safeDiv(this.maleArousalNoSwollenSum, this.maleArousalNoSwollenN)),
        maleForageShareSwollenDay: r4(safeDiv(this.maleDaySwollenForageTicks, this.maleDaySwollenTicks)),
        maleForageShareNoSwollenDay: r4(safeDiv(this.maleDayNoSwollenForageTicks, this.maleDayNoSwollenTicks)),
        lactatingMeanDailyKm: r4(safeDiv(lactKmSum, this.lactatingDistM.size)),
        adultMaleMeanDailyKm: r4(safeDiv(maleKmSum, this.adultMaleDistM.size)),
        lactatingMeanStress: r4(safeDiv(this.lactatingStressSum, this.lactatingStressN)),
      },
      ontogeny: {
        unweanedInfantCount,
        infantSuckleShareDay: r4(safeDiv(this.infantDaySuckleTicks, this.infantDayTicks)),
        infantSolidForageShareDay: r4(safeDiv(this.infantDayForageTicks, this.infantDayTicks)),
        infantNightNurseBouts: this.infantNightNurseBouts,
        infantMeanDistToMotherM: r4(safeDiv(this.infantMotherDistSum, this.infantMotherDistN)),
        infantShareWithin5mMother: r4(safeDiv(this.infantWithin5mTicks, this.infantMotherDistN)),
        motherGroomOwnInfantShare: r4(safeDiv(this.motherGroomOwnInfantTicks, this.motherGroomTicks)),
        juvenilePlayShareDay: r4(safeDiv(this.juvDayPlayTicks, this.juvDayTicks)),
        juvenileForageShareDay: r4(safeDiv(this.juvDayForageTicks, this.juvDayTicks)),
        observationalForageEvents: this.observationalForageEvents,
      },
    };
  }
}

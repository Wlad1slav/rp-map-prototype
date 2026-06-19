import * as bcrypt from 'bcrypt';
import * as fs from 'fs';
import * as path from 'path';
import { EntityManager } from 'typeorm';
import { v4 as uuidv4 } from 'uuid';
import { AppDataSource } from '../db/data-source';
import { ActionType } from '../actions/entities/action-queue.entity';
import {
  ARMY_MIN_SIZE,
  CASUALTY_FLOOR,
  applyCasualties,
  armyAttackPower,
  armyDefensePower,
  armyTotalTroops,
  computeBuildModifier,
} from '../actions/combat-calculator';
import { Building } from '../buildings/entities/building.entity';
import { ProvinceBuilding } from '../buildings/entities/province-building.entity';
import { BuildingTypes } from '../buildings/types/building.types';
import { Province } from '../provinces/entities/province.entity';
import { User } from '../users/entities/user.entity';
import { UserClasses, UserRoles } from '../users/types/users.types';
import { Army } from '../armies/entities/army.entity';
import { ArmyUnit } from '../armies/entities/army-unit.entity';
import { TroopCategory, TroopType } from '../armies/entities/troop-type.entity';
import { Tech } from '../techs/entities/tech.entity';
import {
  BATTLE_RESEARCH_EFFECTS,
  INCOME_RESEARCH_EFFECTS,
  RESEARCH_POINT_EFFECTS,
  UPKEEP_RESEARCH_EFFECTS,
  computeBuildingCap,
} from '../techs/research-effects';
import {
  readSimulationControlState,
  writeSimulationControlState,
} from '../utils/simulation-control';

process.env.NODE_ENV = process.env.NODE_ENV ?? 'development';

type ClassKey = UserClasses.GUILD | UserClasses.HOLY | UserClasses.NOBLE;
type PlanStyle = 'balanced' | 'expansion' | 'economy' | 'military' | 'defense';

interface CliOptions {
  maxTicks: number;
  tickDelayMs: number;
  outDir: string;
  matchup?: string;
  dbSyncEvery: number;
  allowNonLocalDb: boolean;
}

interface SimBuildingInstance {
  id: string;
  buildingType: BuildingTypes;
}

interface SimProvince {
  id: string;
  row: number;
  col: number;
  regionId: string;
  type: string;
  landscape: string;
  resourceType: string;
  polygon: string;
  userId: string | null;
  localTroops: number;
  neighborIds: string[];
  buildings: SimBuildingInstance[];
}

interface SimUnit {
  troopTypeKey: string;
  troopType: TroopType;
  count: number;
}

interface SimArmy {
  id: string;
  name: string | null;
  userId: string;
  provinceId: string;
  flatUpkeep: number;
  units: SimUnit[];
}

interface SimUser {
  id: string;
  login: string;
  countryName: string;
  color: string;
  role: UserRoles;
  targetClass: ClassKey;
  class: UserClasses | null;
  money: number;
  piety: number;
  troops: number;
  researchPoints: number;
  completedResearch: string[];
  capitalProvinceId: string;
}

interface SimState {
  users: Map<string, SimUser>;
  provinces: Map<string, SimProvince>;
  armies: Map<string, SimArmy>;
  buildingsByType: Map<BuildingTypes, Building>;
  buildingsById: Map<string, Building>;
  troopTypesByKey: Map<string, TroopType>;
  troopTypesById: Map<string, TroopType>;
  techsByKey: Map<string, Tech>;
  usefulTechKeys: Set<string>;
  dirtyProvinceIds: Set<string>;
  dirtyBuildings: boolean;
  dirtyArmies: boolean;
}

interface PlannedAction {
  id: string;
  userId: string;
  type: ActionType;
  data: Record<string, any>;
  reason: string;
  score: number;
}

interface CandidatePlan {
  style: PlanStyle;
  actions: PlannedAction[];
  score: number;
  worstCaseScore: number;
}

interface DeploymentDemand {
  farFrontiers: number;
  maxRecruitDistance: number;
  missingRecruitSites: number;
  stoneShortfall: number;
}

interface BattleEvent {
  winnerId: string;
  loserId: string;
  provinceId: string;
  attackerPower: number;
  defenderPower: number;
  attackerLosses: number;
  defenderLosses: number;
  captured: boolean;
}

interface TurnMetrics {
  tick: number;
  firstMoverId: string;
  incomeByUser: Map<string, number>;
  upkeepByUser: Map<string, number>;
  researchByUser: Map<string, number>;
  moneySpentByUser: Map<string, number>;
  pietySpentByUser: Map<string, number>;
  troopsSpentByUser: Map<string, number>;
  casualtiesByUser: Map<string, number>;
  colonizedByUser: Map<string, number>;
  capturedByUser: Map<string, number>;
  buildingsBuiltByUser: Map<string, number>;
  buildingsUpgradedByUser: Map<string, number>;
  techsByUser: Map<string, string[]>;
  recruitedByUser: Map<string, number>;
  actionsSucceededByUser: Map<string, number>;
  actionsFailedByUser: Map<string, number>;
  battles: BattleEvent[];
  events: string[];
}

interface TurnSnapshot {
  tick: number;
  leadUserId: string | null;
  leadScore: number;
  scoreByUser: Record<string, number>;
  ownedByUser: Record<string, number>;
}

interface SimulationRunResult {
  matchup: string;
  winnerId: string | null;
  winnerLogin: string | null;
  advantageUserId: string | null;
  advantageLogin: string | null;
  balanced: boolean;
  ticks: number;
  gamechanger: string;
  final: any;
}

interface BalanceAssessment {
  balanced: boolean;
  advantageUserId: string | null;
  provinceGap: number;
  provinceGapPercent: number;
  thresholdPercent: number;
}

const API_ROOT = path.resolve(__dirname, '..', '..');
const DATA_DIR = path.join(API_ROOT, 'data');
const DEFAULT_OUT_DIR = path.join(
  API_ROOT,
  'logs',
  'class-balance',
  new Date().toISOString().replace(/[:.]/g, '-'),
);

const WORLD_ROWS = 10;
const WORLD_COLS = 20;
const WORLD_WIDTH = 1200;
const WORLD_HEIGHT = 600;
const TOTAL_PROVINCES = WORLD_ROWS * WORLD_COLS;
const STARTING_MONEY = 5000;
const STARTING_TROOPS = 3000;
const STARTING_RESEARCH = 10;
const COLONIZE_COST = 500;
const SIM_PASSWORD = 'sim-balance-2026';
const WEST_LOGIN = 'sim-west';
const EAST_LOGIN = 'sim-east';
const MAX_ACTIONS_PER_USER = 16;
const EVAL_PLAN_LIMIT = 4;
const BALANCE_PROVINCE_GAP_THRESHOLD = 0.10;
const FRONTIER_RECRUIT_DISTANCE_GOAL = 3;
const MAX_FORWARD_RECRUIT_SITES = 8;
const CLASS_KEYS: ClassKey[] = [UserClasses.GUILD, UserClasses.HOLY, UserClasses.NOBLE];
const DEFAULT_MATCHUPS: Array<[ClassKey, ClassKey]> = [
  [UserClasses.GUILD, UserClasses.NOBLE],
  [UserClasses.GUILD, UserClasses.HOLY],
  [UserClasses.NOBLE, UserClasses.HOLY],
];

const CLASS_ROOT_TECH: Record<ClassKey, string> = {
  [UserClasses.GUILD]: 'guild.merchant_guilds',
  [UserClasses.HOLY]: 'holy.holy_order',
  [UserClasses.NOBLE]: 'noble.house',
};

const CLASS_COLORS: Record<ClassKey, string> = {
  [UserClasses.GUILD]: '#b45309',
  [UserClasses.HOLY]: '#eab308',
  [UserClasses.NOBLE]: '#7c3aed',
};

const RESOURCE_VALUE: Record<string, number> = {
  gold: 120,
  iron: 90,
  stone: 85,
  wood: 65,
  grain: 55,
};

const MINE_INCOME_BY_RESOURCE: Record<string, number> = {
  stone: 75,
  iron: 125,
  gold: 300,
};

const CLASS_RESTRICTED_TROOPS: Partial<Record<string, UserClasses>> = {
  noble_knights: UserClasses.NOBLE,
  paladins: UserClasses.HOLY,
  mercenaries: UserClasses.GUILD,
};

const PIETY_COST_TROOPS = new Set(['paladins']);
const NO_POOL_TROOPS = new Set(['mercenaries']);
const IGNORED_TECH_KEYS = new Set(['guild.spy_network']);
const DIRECT_ENGINE_TECH_KEYS = new Set(['military.best_logistics']);

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    maxTicks: 700,
    tickDelayMs: 0,
    outDir: DEFAULT_OUT_DIR,
    dbSyncEvery: 1,
    allowNonLocalDb: false,
  };

  const hasExplicitFlags = argv.some((arg) => arg.startsWith('--'));
  if (!hasExplicitFlags) {
    applyNpmConfigArgFallback(options, argv);
    return options;
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    const eqIndex = arg.indexOf('=');
    const key = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    const inlineValue = eqIndex >= 0 ? arg.slice(eqIndex + 1) : undefined;

    if (key === '--help') {
      printHelpAndExit();
    }
    if (key === '--max-ticks') {
      const value = inlineValue ?? next;
      if (!value) throw new Error('--max-ticks requires a value');
      options.maxTicks = parsePositiveInt(value, '--max-ticks');
      if (!inlineValue) i++;
      continue;
    }
    if (key === '--tick-delay-ms') {
      const value = inlineValue ?? next;
      if (!value) throw new Error('--tick-delay-ms requires a value');
      options.tickDelayMs = parsePositiveInt(value, '--tick-delay-ms', true);
      if (!inlineValue) i++;
      continue;
    }
    if (key === '--out-dir') {
      const value = inlineValue ?? next;
      if (!value) throw new Error('--out-dir requires a value');
      options.outDir = path.isAbsolute(value) ? value : path.resolve(process.cwd(), value);
      if (!inlineValue) i++;
      continue;
    }
    if (key === '--matchup') {
      const value = inlineValue ?? next;
      if (!value) throw new Error('--matchup requires a value');
      options.matchup = value.toLowerCase();
      if (!inlineValue) i++;
      continue;
    }
    if (key === '--db-sync-every') {
      const value = inlineValue ?? next;
      if (!value) throw new Error('--db-sync-every requires a value');
      options.dbSyncEvery = parsePositiveInt(value, '--db-sync-every');
      if (!inlineValue) i++;
      continue;
    }
    if (key === '--allow-nonlocal-db') {
      options.allowNonLocalDb = true;
      continue;
    }

    throw new Error(`Unknown argument: ${arg}`);
  }

  return options;
}

function applyNpmConfigArgFallback(options: CliOptions, positionalArgs: string[]): void {
  const positional = [...positionalArgs];
  const readNpmConfig = (name: string): string | undefined => {
    const raw = process.env[`npm_config_${name.replace(/-/g, '_')}`];
    if (!raw || raw === 'false') return undefined;
    return raw === 'true' ? positional.shift() : raw;
  };

  const maxTicks = readNpmConfig('max-ticks');
  if (maxTicks) options.maxTicks = parsePositiveInt(maxTicks, '--max-ticks');

  const tickDelayMs = readNpmConfig('tick-delay-ms');
  if (tickDelayMs) options.tickDelayMs = parsePositiveInt(tickDelayMs, '--tick-delay-ms', true);

  const matchup = readNpmConfig('matchup');
  if (matchup) options.matchup = matchup.toLowerCase();

  const outDir = readNpmConfig('out-dir');
  if (outDir) options.outDir = path.isAbsolute(outDir) ? outDir : path.resolve(process.cwd(), outDir);

  const dbSyncEvery = readNpmConfig('db-sync-every');
  if (dbSyncEvery) options.dbSyncEvery = parsePositiveInt(dbSyncEvery, '--db-sync-every');

  if (process.env.npm_config_allow_nonlocal_db === 'true') {
    options.allowNonLocalDb = true;
  }

  if (positional.length > 0) {
    throw new Error(`Unknown positional argument(s): ${positional.join(' ')}`);
  }
}

function printHelpAndExit(): never {
  console.log([
    'Usage: npm run simulate:class-balance -- [options]',
    '',
    'Options:',
    '  --max-ticks <n>          Tick cap per matchup, default 700.',
    '  --tick-delay-ms <n>      Delay after each tick for web-map inspection, default 0.',
    '  --db-sync-every <n>      Persist state every n ticks, default 1.',
    '  --matchup <a:b>          Run only one matchup, e.g. guild:noble.',
    '  --out-dir <path>         Log output directory.',
    '  --allow-nonlocal-db      Override localhost DB guard. Still blocked in production.',
    '',
    'Default matchups: guild:noble, guild:holy, noble:holy.',
  ].join('\n'));
  process.exit(0);
}

function parsePositiveInt(value: string, label: string, allowZero = false): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < (allowZero ? 0 : 1)) {
    throw new Error(`${label} must be ${allowZero ? 'a non-negative' : 'a positive'} integer`);
  }
  return parsed;
}

function readJsonArray<T>(filePath: string): T[] {
  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  if (!Array.isArray(parsed)) {
    throw new Error(`${filePath} must contain a JSON array`);
  }
  return parsed as T[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureLocalSimulationTarget(options: CliOptions): void {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run class balance simulation with NODE_ENV=production');
  }

  const host = (process.env.DB_HOST ?? '').toLowerCase();
  const localHosts = new Set(['localhost', '127.0.0.1', '::1']);
  if (!options.allowNonLocalDb && !localHosts.has(host)) {
    throw new Error(
      `Refusing to reset DB_HOST=${process.env.DB_HOST}. Use --allow-nonlocal-db only for an isolated test database.`,
    );
  }
}

function csvEscape(value: unknown): string {
  const text = String(value ?? '');
  if (!/[",\n]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

function mapInc(map: Map<string, number>, key: string, delta: number): void {
  map.set(key, (map.get(key) ?? 0) + delta);
}

function mapPush(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key) ?? [];
  list.push(value);
  map.set(key, list);
}

function asUserClass(value: string): ClassKey {
  if (!CLASS_KEYS.includes(value as ClassKey)) {
    throw new Error(`Unknown class "${value}". Expected one of: ${CLASS_KEYS.join(', ')}`);
  }
  return value as ClassKey;
}

function matchupPairs(options: CliOptions): Array<[ClassKey, ClassKey]> {
  if (!options.matchup) {
    return DEFAULT_MATCHUPS;
  }

  const [west, east] = options.matchup.split(':');
  if (!west || !east) {
    throw new Error('--matchup must be formatted as classA:classB, for example guild:noble');
  }
  return [[asUserClass(west), asUserClass(east)]];
}

async function upsertStaticData(manager: EntityManager): Promise<void> {
  const buildingRows = readJsonArray<any>(path.join(DATA_DIR, 'buildings.json'));
  for (const row of buildingRows) {
    const repo = manager.getRepository(Building);
    const existing = await repo.findOne({ where: { type: row.type } });
    const patch = {
      name: row.name,
      description: row.description,
      income: row.income,
      upkeep: row.upkeep,
      modifier: row.modifier,
      cost: row.cost,
      upgrade_to: row.upgrade_to,
      requirement_tech: row.requirement_tech ?? [],
      requirement_building: row.requirement_building,
      buildable: row.buildable ?? true,
      destructible: row.destructible ?? true,
      unique_per_province: row.unique_per_province ?? false,
      allowed_province_resources: row.allowed_province_resources ?? null,
      requirement_resource: row.requirement_resource ?? null,
      requirement_resource_amount: row.requirement_resource_amount ?? null,
      visible: row.visible ?? false,
      can_recruit: row.can_recruit ?? false,
    };
    if (existing) {
      await repo.update(existing.id, patch);
    } else {
      await repo.save(repo.create({ type: row.type, ...patch }));
    }
  }

  const troopRows = readJsonArray<any>(path.join(DATA_DIR, 'troop-types.json'));
  for (const row of troopRows) {
    const repo = manager.getRepository(TroopType);
    const existing = await repo.findOne({ where: { key: row.key } });
    const patch = {
      name: row.name,
      description: row.description,
      category: row.category as TroopCategory,
      cost_per_100: row.cost_per_100,
      attack: row.attack,
      defense: row.defense,
      upkeep_per_100: row.upkeep_per_100,
      tech_requirement: row.tech_requirement ?? null,
      building_requirement: row.building_requirement ?? null,
    };
    if (existing) {
      await repo.update(existing.id, patch);
    } else {
      await repo.save(repo.create({ key: row.key, ...patch }));
    }
  }

  const techRows = readJsonArray<any>(path.join(DATA_DIR, 'techs.json'));
  for (const row of techRows) {
    const repo = manager.getRepository(Tech);
    const existing = await repo.findOne({ where: { key: row.key } });
    const patch = {
      name: row.name,
      description: row.description,
      branch: row.branch,
      isClassRoot: row.isClassRoot ?? false,
      cost: row.cost ?? 0,
      prerequisites: row.prerequisites ?? [],
    };
    if (existing) {
      await repo.update(existing.id, patch);
    } else {
      await repo.save(repo.create({ key: row.key, ...patch }));
    }
  }
}

async function resetSimulationDatabase(manager: EntityManager): Promise<void> {
  await manager.query('SET FOREIGN_KEY_CHECKS = 0');
  try {
    for (const table of [
      'action_queue',
      'actions_log',
      'execution_locks',
      'army_units',
      'armies',
      'province_building',
      'provinces',
      'users',
    ]) {
      await manager.query(`DELETE FROM \`${table}\``);
    }
  } finally {
    await manager.query('SET FOREIGN_KEY_CHECKS = 1');
  }
}

function createRng(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h += h << 13;
    h ^= h >>> 7;
    h += h << 3;
    h ^= h >>> 17;
    h += h << 5;
    return (h >>> 0) / 4294967296;
  };
}

function weightedPick(rng: () => number, entries: Array<{ value: string; weight: number }>): string {
  const total = entries.reduce((sum, entry) => sum + entry.weight, 0);
  let roll = rng() * total;
  for (const entry of entries) {
    roll -= entry.weight;
    if (roll <= 0) return entry.value;
  }
  return entries[entries.length - 1].value;
}

async function createSymmetricWorld(manager: EntityManager): Promise<Province[]> {
  const rng = createRng('class-balance-symmetric-world');
  const landscapes = [
    { value: 'plains', weight: 35 },
    { value: 'forest', weight: 25 },
    { value: 'mountain', weight: 18 },
    { value: 'desert', weight: 12 },
    { value: 'hills', weight: 10 },
  ];
  const resources = [
    { value: 'grain', weight: 26 },
    { value: 'wood', weight: 24 },
    { value: 'iron', weight: 20 },
    { value: 'stone', weight: 18 },
    { value: 'gold', weight: 12 },
  ];

  const cellWidth = WORLD_WIDTH / WORLD_COLS;
  const cellHeight = WORLD_HEIGHT / WORLD_ROWS;
  const generated = new Map<string, { landscape: string; resourceType: string }>();
  const provinceRows: Province[] = [];

  for (let row = 0; row < WORLD_ROWS; row++) {
    for (let col = 0; col < WORLD_COLS; col++) {
      const mirrorRow = WORLD_ROWS - 1 - row;
      const mirrorCol = WORLD_COLS - 1 - col;
      const canonical = row < mirrorRow || (row === mirrorRow && col <= mirrorCol)
        ? `${row}:${col}`
        : `${mirrorRow}:${mirrorCol}`;

      let terrain = generated.get(canonical);
      if (!terrain) {
        terrain = {
          landscape: weightedPick(rng, landscapes),
          resourceType: weightedPick(rng, resources),
        };
        generated.set(canonical, terrain);
      }

      const x1 = col * cellWidth;
      const y1 = row * cellHeight;
      const x2 = x1 + cellWidth;
      const y2 = y1 + cellHeight;

      provinceRows.push(manager.create(Province, {
        type: 'land',
        landscape: terrain.landscape,
        polygon: `M${x1} ${y1} H${x2} V${y2} H${x1} Z`,
        resource_type: terrain.resourceType,
        region_id: `sim-r${row}-c${col}`,
        user_id: null,
        local_troops: 0,
        neighbor_ids: [],
      }));
    }
  }

  const saved = await manager.save(Province, provinceRows);
  const byRegion = new Map(saved.map((province) => [province.region_id, province]));

  for (const province of saved) {
    const match = province.region_id.match(/^sim-r(\d+)-c(\d+)$/);
    if (!match) continue;
    const row = Number(match[1]);
    const col = Number(match[2]);
    const neighbors: string[] = [];
    for (const [dr, dc] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      const nr = row + dr;
      const nc = col + dc;
      if (nr < 0 || nr >= WORLD_ROWS || nc < 0 || nc >= WORLD_COLS) continue;
      const neighbor = byRegion.get(`sim-r${nr}-c${nc}`);
      if (neighbor) neighbors.push(neighbor.id);
    }
    province.neighbor_ids = neighbors;
  }

  await manager.save(Province, saved);
  return saved;
}

async function ensureSimulationUsers(manager: EntityManager): Promise<[User, User]> {
  const passwordHash = await bcrypt.hash(SIM_PASSWORD, 10);
  const configs = [
    {
      login: WEST_LOGIN,
      color: '#ef4444',
      role: UserRoles.ADMIN,
      country_name: 'Simulation West',
    },
    {
      login: EAST_LOGIN,
      color: '#2563eb',
      role: UserRoles.PLAYER,
      country_name: 'Simulation East',
    },
  ];

  const users: User[] = [];
  for (const config of configs) {
    const user = manager.create(User, {
      login: config.login,
      password: passwordHash,
      role: config.role,
      country_name: config.country_name,
      color: config.color,
      is_new: false,
      money: STARTING_MONEY,
      piety: 0,
      troops: STARTING_TROOPS,
      research_points: STARTING_RESEARCH,
      completed_research: [],
      class: null,
    });
    users.push(await manager.save(User, user));
  }

  return [users[0], users[1]];
}

function parseRegionPosition(regionId: string): { row: number; col: number } {
  const match = regionId.match(/^sim-r(\d+)-c(\d+)$/);
  if (!match) {
    return { row: 0, col: 0 };
  }
  return { row: Number(match[1]), col: Number(match[2]) };
}

async function loadStaticIndexes(manager: EntityManager): Promise<{
  buildingsByType: Map<BuildingTypes, Building>;
  buildingsById: Map<string, Building>;
  troopTypesByKey: Map<string, TroopType>;
  troopTypesById: Map<string, TroopType>;
  techsByKey: Map<string, Tech>;
  usefulTechKeys: Set<string>;
}> {
  const [buildings, troopTypes, techs] = await Promise.all([
    manager.find(Building),
    manager.find(TroopType),
    manager.find(Tech),
  ]);

  const buildingsByType = new Map(buildings.map((building) => [building.type, building]));
  const buildingsById = new Map(buildings.map((building) => [building.id, building]));
  const troopTypesByKey = new Map(troopTypes.map((troopType) => [troopType.key, troopType]));
  const troopTypesById = new Map(troopTypes.map((troopType) => [troopType.id, troopType]));
  const techsByKey = new Map(techs.map((tech) => [tech.key, tech]));
  const usefulTechKeys = computeUsefulTechKeys(techs, buildings, troopTypes);

  return { buildingsByType, buildingsById, troopTypesByKey, troopTypesById, techsByKey, usefulTechKeys };
}

function computeUsefulTechKeys(
  techs: Tech[],
  buildings: Building[],
  troopTypes: TroopType[],
): Set<string> {
  const direct = new Set<string>([
    ...Object.keys(INCOME_RESEARCH_EFFECTS),
    ...Object.keys(RESEARCH_POINT_EFFECTS),
    ...Object.keys(UPKEEP_RESEARCH_EFFECTS),
    ...Object.keys(BATTLE_RESEARCH_EFFECTS),
    ...DIRECT_ENGINE_TECH_KEYS,
  ]);

  for (const tech of techs) {
    if (tech.isClassRoot) direct.add(tech.key);
  }
  for (const building of buildings) {
    for (const techKey of building.requirement_tech ?? []) {
      direct.add(techKey);
    }
  }
  for (const troopType of troopTypes) {
    if (troopType.tech_requirement) direct.add(troopType.tech_requirement);
  }
  for (const ignored of IGNORED_TECH_KEYS) {
    direct.delete(ignored);
  }

  const prerequisitesByTech = new Map(techs.map((tech) => [tech.key, tech.prerequisites ?? []]));
  const useful = new Set<string>();
  const visit = (key: string) => {
    if (useful.has(key) || IGNORED_TECH_KEYS.has(key)) return;
    useful.add(key);
    for (const prereq of prerequisitesByTech.get(key) ?? []) {
      visit(prereq);
    }
  };

  for (const key of direct) visit(key);
  return useful;
}

async function resetMatchupState(
  manager: EntityManager,
  westUser: User,
  eastUser: User,
  westClass: ClassKey,
  eastClass: ClassKey,
): Promise<SimState> {
  await manager.query('DELETE FROM `action_queue`');
  await manager.query('DELETE FROM `actions_log`');
  await manager.query('DELETE FROM `army_units`');
  await manager.query('DELETE FROM `armies`');
  await manager.query('DELETE FROM `province_building`');
  await manager.query('UPDATE `provinces` SET `user_id` = NULL, `local_troops` = 0');

  const staticIndexes = await loadStaticIndexes(manager);
  const capital = staticIndexes.buildingsByType.get(BuildingTypes.CAPITAL);
  if (!capital) {
    throw new Error('CAPITAL building template is missing');
  }

  const provinceRows = await manager.find(Province);
  provinceRows.sort((a, b) => {
    const ap = parseRegionPosition(a.region_id);
    const bp = parseRegionPosition(b.region_id);
    return ap.row - bp.row || ap.col - bp.col || a.region_id.localeCompare(b.region_id);
  });
  if (provinceRows.length !== TOTAL_PROVINCES) {
    throw new Error(`Expected ${TOTAL_PROVINCES} simulation provinces, found ${provinceRows.length}`);
  }

  const westCapital = provinceRows.find((province) => province.region_id === `sim-r${WORLD_ROWS - 1}-c0`);
  const eastCapital = provinceRows.find((province) => province.region_id === `sim-r0-c${WORLD_COLS - 1}`);
  if (!westCapital || !eastCapital) {
    throw new Error('Simulation capital provinces are missing');
  }

  await manager.update(User, westUser.id, {
    country_name: `West ${westClass}`,
    color: '#ef4444',
    is_new: false,
    money: STARTING_MONEY,
    piety: 0,
    troops: STARTING_TROOPS,
    research_points: STARTING_RESEARCH,
    completed_research: [],
    class: null,
  });
  await manager.update(User, eastUser.id, {
    country_name: `East ${eastClass}`,
    color: '#2563eb',
    is_new: false,
    money: STARTING_MONEY,
    piety: 0,
    troops: STARTING_TROOPS,
    research_points: STARTING_RESEARCH,
    completed_research: [],
    class: null,
  });

  westCapital.user_id = westUser.id;
  eastCapital.user_id = eastUser.id;
  await manager.save(Province, [westCapital, eastCapital]);

  const westCapitalBuildingId = uuidv4();
  const eastCapitalBuildingId = uuidv4();
  await manager.insert(ProvinceBuilding, [
    {
      id: westCapitalBuildingId,
      province_id: westCapital.id,
      building_id: capital.id,
    } as any,
    {
      id: eastCapitalBuildingId,
      province_id: eastCapital.id,
      building_id: capital.id,
    } as any,
  ]);

  const provinces = new Map<string, SimProvince>();
  for (const province of provinceRows) {
    const { row, col } = parseRegionPosition(province.region_id);
    provinces.set(province.id, {
      id: province.id,
      row,
      col,
      regionId: province.region_id,
      type: province.type,
      landscape: province.landscape,
      resourceType: province.resource_type,
      polygon: province.polygon,
      userId: province.id === westCapital.id
        ? westUser.id
        : province.id === eastCapital.id
          ? eastUser.id
          : null,
      localTroops: 0,
      neighborIds: province.neighbor_ids ?? [],
      buildings: [],
    });
  }

  provinces.get(westCapital.id)!.buildings.push({
    id: westCapitalBuildingId,
    buildingType: BuildingTypes.CAPITAL,
  });
  provinces.get(eastCapital.id)!.buildings.push({
    id: eastCapitalBuildingId,
    buildingType: BuildingTypes.CAPITAL,
  });

  const users = new Map<string, SimUser>([
    [westUser.id, {
      id: westUser.id,
      login: WEST_LOGIN,
      countryName: `West ${westClass}`,
      color: '#ef4444',
      role: UserRoles.ADMIN,
      targetClass: westClass,
      class: null,
      money: STARTING_MONEY,
      piety: 0,
      troops: STARTING_TROOPS,
      researchPoints: STARTING_RESEARCH,
      completedResearch: [],
      capitalProvinceId: westCapital.id,
    }],
    [eastUser.id, {
      id: eastUser.id,
      login: EAST_LOGIN,
      countryName: `East ${eastClass}`,
      color: '#2563eb',
      role: UserRoles.PLAYER,
      targetClass: eastClass,
      class: null,
      money: STARTING_MONEY,
      piety: 0,
      troops: STARTING_TROOPS,
      researchPoints: STARTING_RESEARCH,
      completedResearch: [],
      capitalProvinceId: eastCapital.id,
    }],
  ]);

  return {
    users,
    provinces,
    armies: new Map(),
    ...staticIndexes,
    dirtyProvinceIds: new Set(provinceRows.map((province) => province.id)),
    dirtyBuildings: true,
    dirtyArmies: true,
  };
}

function cloneState(state: SimState): SimState {
  return {
    users: new Map([...state.users.entries()].map(([id, user]) => [id, {
      ...user,
      completedResearch: [...user.completedResearch],
    }])),
    provinces: new Map([...state.provinces.entries()].map(([id, province]) => [id, {
      ...province,
      neighborIds: [...province.neighborIds],
      buildings: province.buildings.map((building) => ({ ...building })),
    }])),
    armies: new Map([...state.armies.entries()].map(([id, army]) => [id, {
      ...army,
      units: army.units.map((unit) => ({ ...unit })),
    }])),
    buildingsByType: state.buildingsByType,
    buildingsById: state.buildingsById,
    troopTypesByKey: state.troopTypesByKey,
    troopTypesById: state.troopTypesById,
    techsByKey: state.techsByKey,
    usefulTechKeys: state.usefulTechKeys,
    dirtyProvinceIds: new Set(state.dirtyProvinceIds),
    dirtyBuildings: state.dirtyBuildings,
    dirtyArmies: state.dirtyArmies,
  };
}

function emptyMetrics(tick: number, firstMoverId: string): TurnMetrics {
  return {
    tick,
    firstMoverId,
    incomeByUser: new Map(),
    upkeepByUser: new Map(),
    researchByUser: new Map(),
    moneySpentByUser: new Map(),
    pietySpentByUser: new Map(),
    troopsSpentByUser: new Map(),
    casualtiesByUser: new Map(),
    colonizedByUser: new Map(),
    capturedByUser: new Map(),
    buildingsBuiltByUser: new Map(),
    buildingsUpgradedByUser: new Map(),
    techsByUser: new Map(),
    recruitedByUser: new Map(),
    actionsSucceededByUser: new Map(),
    actionsFailedByUser: new Map(),
    battles: [],
    events: [],
  };
}

function getUserProvinces(state: SimState, userId: string): SimProvince[] {
  return [...state.provinces.values()].filter((province) => province.userId === userId);
}

function getUserArmies(state: SimState, userId: string): SimArmy[] {
  return [...state.armies.values()].filter((army) => army.userId === userId);
}

function getProvinceBuildings(state: SimState, province: SimProvince): Building[] {
  return province.buildings
    .map((instance) => state.buildingsByType.get(instance.buildingType))
    .filter((building): building is Building => Boolean(building));
}

function userHasBuilding(state: SimState, userId: string, buildingType: string): boolean {
  return getUserProvinces(state, userId).some((province) =>
    province.buildings.some((building) => building.buildingType === buildingType),
  );
}

function canRecruitAtProvince(state: SimState, province: SimProvince, userId: string): boolean {
  if (province.userId !== userId) return false;
  return getProvinceBuildings(state, province).some((building) => building.can_recruit);
}

function countOwnedResources(state: SimState, userId: string): Record<string, { produced: number; used: number }> {
  const result: Record<string, { produced: number; used: number }> = {
    stone: { produced: 0, used: 0 },
    iron: { produced: 0, used: 0 },
    gold: { produced: 0, used: 0 },
    wood: { produced: 0, used: 0 },
  };

  for (const province of getUserProvinces(state, userId)) {
    for (const instance of province.buildings) {
      const building = state.buildingsByType.get(instance.buildingType);
      if (!building) continue;
      if (building.type === BuildingTypes.MINE && result[province.resourceType]) {
        result[province.resourceType].produced++;
      }
      if (building.type === BuildingTypes.FORESTRY) {
        result.wood.produced++;
      }
      if (building.requirement_resource && result[building.requirement_resource]) {
        result[building.requirement_resource].used += building.requirement_resource_amount ?? 1;
      }
    }
  }

  return result;
}

function parseNumber(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function computeUserIncomeAndResearch(state: SimState, user: SimUser): {
  income: number;
  research: number;
  troopIncome: number;
  pietyIncome: number;
} {
  const provinces = getUserProvinces(state, user.id);
  let incomeTotal = 0;
  let barracksCount = 0;
  let capitalCount = 1;
  let researchTotal = 0;
  let farmGardenIncome = 0;
  let pietyCount = 0;

  for (const province of provinces) {
    for (const building of getProvinceBuildings(state, province)) {
      switch (building.type) {
        case BuildingTypes.BARRACKS:
          barracksCount++;
          break;
        case BuildingTypes.CAPITAL:
          barracksCount++;
          researchTotal++;
          incomeTotal += parseNumber(building.income);
          break;
        case BuildingTypes.LIBRARY:
          researchTotal++;
          break;
        case BuildingTypes.FARM:
        case BuildingTypes.GARDEN:
          farmGardenIncome += parseNumber(building.income);
          incomeTotal += parseNumber(building.income);
          break;
        case BuildingTypes.MINE:
          incomeTotal += MINE_INCOME_BY_RESOURCE[province.resourceType] ?? 0;
          break;
        case BuildingTypes.TEMPLE:
          pietyCount += 1;
          incomeTotal += parseNumber(building.income);
          break;
        case BuildingTypes.CATHEDRAL:
          pietyCount += 2;
          incomeTotal += parseNumber(building.income);
          break;
        case BuildingTypes.FORESTRY:
          incomeTotal += parseNumber(building.income);
          break;
        case BuildingTypes.FORT:
          break;
        default:
          incomeTotal += parseNumber(building.income);
      }
    }
  }

  const incomeCtx = {
    incomeTotal,
    barracksCount,
    farmGardenIncome,
    provinceCount: provinces.length,
    capitalCount,
  };
  for (const techKey of user.completedResearch) {
    INCOME_RESEARCH_EFFECTS[techKey]?.(incomeCtx);
  }

  const rpCtx = { researchTotal, capitalCount };
  for (const techKey of user.completedResearch) {
    RESEARCH_POINT_EFFECTS[techKey]?.(rpCtx);
  }

  return {
    income: incomeCtx.incomeTotal,
    research: rpCtx.researchTotal,
    troopIncome: user.money > 0 && barracksCount > 0 ? barracksCount * 50 : 0,
    pietyIncome: pietyCount * 10,
  };
}

function computeUserUpkeep(state: SimState, user: SimUser): { moneyUpkeep: number; pietyUpkeep: number } {
  const armyUpkeepBuildings = new Set<string>([
    BuildingTypes.FORT,
    BuildingTypes.BARRACKS,
    BuildingTypes.ARMORY,
  ]);
  let buildingUpkeep = 0;
  for (const province of getUserProvinces(state, user.id)) {
    for (const building of getProvinceBuildings(state, province)) {
      if (armyUpkeepBuildings.has(building.type)) {
        buildingUpkeep += parseNumber(building.upkeep);
      }
    }
  }

  let armyUpkeep = 0;
  let pietyUpkeep = 0;
  for (const army of getUserArmies(state, user.id)) {
    armyUpkeep += army.flatUpkeep;
    for (const unit of army.units) {
      const amount = Math.ceil(Math.max(0, unit.count) / 100) * (unit.troopType.upkeep_per_100 ?? 0);
      if (unit.troopType.key === 'paladins') {
        pietyUpkeep += amount;
      } else {
        armyUpkeep += amount;
      }
    }
  }

  const upkeepCtx = { totalUpkeep: buildingUpkeep + armyUpkeep };
  for (const techKey of user.completedResearch) {
    UPKEEP_RESEARCH_EFFECTS[techKey]?.(upkeepCtx);
  }

  return { moneyUpkeep: upkeepCtx.totalUpkeep, pietyUpkeep };
}

function applyIncomeAndUpkeep(state: SimState, metrics: TurnMetrics): void {
  for (const user of state.users.values()) {
    const income = computeUserIncomeAndResearch(state, user);
    const upkeep = computeUserUpkeep(state, user);
    user.money += income.income;
    user.troops += income.troopIncome;
    user.researchPoints += income.research;
    user.piety += income.pietyIncome;
    user.money = Math.max(0, user.money - upkeep.moneyUpkeep);
    user.piety = Math.max(0, user.piety - upkeep.pietyUpkeep);
    metrics.incomeByUser.set(user.id, income.income);
    metrics.researchByUser.set(user.id, income.research);
    metrics.upkeepByUser.set(user.id, upkeep.moneyUpkeep + upkeep.pietyUpkeep);
  }
}

function canResearchTech(state: SimState, user: SimUser, tech: Tech): boolean {
  if (IGNORED_TECH_KEYS.has(tech.key)) return false;
  if (!state.usefulTechKeys.has(tech.key)) return false;
  if (user.completedResearch.includes(tech.key)) return false;
  if (user.researchPoints < tech.cost) return false;
  if ((tech.prerequisites ?? []).some((key) => !user.completedResearch.includes(key))) return false;

  if (tech.isClassRoot) {
    return !user.class && tech.branch === user.targetClass;
  }

  if (CLASS_KEYS.includes(tech.branch as ClassKey)) {
    return user.targetClass === tech.branch && (user.class === null || user.class === tech.branch);
  }

  return true;
}

function executeResearch(state: SimState, user: SimUser, techKey: string, metrics?: TurnMetrics): void {
  const tech = state.techsByKey.get(techKey);
  if (!tech) throw new Error(`Unknown tech: ${techKey}`);
  if (!canResearchTech(state, user, tech)) throw new Error(`Cannot research ${techKey}`);

  user.researchPoints -= tech.cost;
  user.completedResearch.push(tech.key);
  if (tech.isClassRoot) {
    user.class = tech.branch as UserClasses;
  }
  if (metrics) {
    mapPush(metrics.techsByUser, user.id, tech.key);
    metrics.events.push(`${user.login} researched ${tech.key}`);
  }
}

function canBuildInProvince(state: SimState, user: SimUser, province: SimProvince, building: Building): boolean {
  if (province.userId !== user.id) return false;
  if (!building.buildable) return false;
  if (building.requirement_building) return false;
  if ((building.requirement_tech ?? []).some((key) => !user.completedResearch.includes(key))) return false;
  if (user.money < parseNumber(building.cost)) return false;
  if (province.buildings.length >= computeBuildingCap(province.landscape, user.completedResearch)) return false;
  if (building.unique_per_province && province.buildings.some((instance) => instance.buildingType === building.type)) {
    return false;
  }
  if (building.allowed_province_resources?.length && !building.allowed_province_resources.includes(province.resourceType)) {
    return false;
  }
  if (building.requirement_resource) {
    const resources = countOwnedResources(state, user.id);
    const current = resources[building.requirement_resource];
    if (!current) return false;
    if (current.produced - current.used < (building.requirement_resource_amount ?? 1)) {
      return false;
    }
  }
  return true;
}

function executeBuild(
  state: SimState,
  user: SimUser,
  provinceId: string,
  buildingType: BuildingTypes,
  metrics?: TurnMetrics,
): void {
  const province = state.provinces.get(provinceId);
  const building = state.buildingsByType.get(buildingType);
  if (!province) throw new Error('Province not found');
  if (!building) throw new Error('Building not found');
  if (!canBuildInProvince(state, user, province, building)) throw new Error(`Cannot build ${buildingType}`);

  const cost = parseNumber(building.cost);
  user.money -= cost;
  province.buildings.push({ id: uuidv4(), buildingType });
  state.dirtyBuildings = true;
  if (metrics) {
    mapInc(metrics.moneySpentByUser, user.id, cost);
    mapInc(metrics.buildingsBuiltByUser, user.id, 1);
  }
}

function canUpgradeBuilding(state: SimState, user: SimUser, province: SimProvince, instance: SimBuildingInstance): boolean {
  if (province.userId !== user.id) return false;
  const current = state.buildingsByType.get(instance.buildingType);
  if (!current?.upgrade_to) return false;
  const target = state.buildingsByType.get(current.upgrade_to);
  if (!target) return false;
  if (target.requirement_building !== current.type) return false;
  if ((target.requirement_tech ?? []).some((key) => !user.completedResearch.includes(key))) return false;
  if (target.allowed_province_resources?.length && !target.allowed_province_resources.includes(province.resourceType)) {
    return false;
  }
  return user.money >= parseNumber(target.cost);
}

function executeUpgrade(
  state: SimState,
  user: SimUser,
  provinceId: string,
  provinceBuildingId: string,
  metrics?: TurnMetrics,
): void {
  const province = state.provinces.get(provinceId);
  if (!province) throw new Error('Province not found');
  const instance = province.buildings.find((building) => building.id === provinceBuildingId);
  if (!instance) throw new Error('Province building not found');
  if (!canUpgradeBuilding(state, user, province, instance)) throw new Error('Cannot upgrade building');
  const targetType = state.buildingsByType.get(instance.buildingType)!.upgrade_to!;
  const target = state.buildingsByType.get(targetType)!;
  const cost = parseNumber(target.cost);
  user.money -= cost;
  instance.buildingType = targetType;
  state.dirtyBuildings = true;
  if (metrics) {
    mapInc(metrics.moneySpentByUser, user.id, cost);
    mapInc(metrics.buildingsUpgradedByUser, user.id, 1);
  }
}

function recruitmentCostForUnit(unit: { troopType: TroopType; count: number }): number {
  return Math.ceil((unit.count / 100) * (unit.troopType.cost_per_100 ?? 0));
}

function validateAndPayRecruitment(
  state: SimState,
  user: SimUser,
  units: Array<{ troopTypeKey: string; count: number }>,
  metrics?: TurnMetrics,
): SimUnit[] {
  const resolved: SimUnit[] = [];
  let moneyCost = 0;
  let pietyCost = 0;
  let troopPoolCost = 0;

  for (const unit of units) {
    if (!Number.isFinite(unit.count) || unit.count < ARMY_MIN_SIZE) {
      throw new Error(`Invalid recruit count for ${unit.troopTypeKey}`);
    }
    const troopType = state.troopTypesByKey.get(unit.troopTypeKey);
    if (!troopType) throw new Error(`Unknown troop type ${unit.troopTypeKey}`);
    const requiredClass = CLASS_RESTRICTED_TROOPS[troopType.key];
    if (requiredClass && user.class !== requiredClass) {
      throw new Error(`${troopType.key} requires class ${requiredClass}`);
    }
    if (troopType.tech_requirement && !user.completedResearch.includes(troopType.tech_requirement)) {
      throw new Error(`${troopType.key} requires tech ${troopType.tech_requirement}`);
    }
    if (troopType.building_requirement && !userHasBuilding(state, user.id, troopType.building_requirement)) {
      throw new Error(`${troopType.key} requires building ${troopType.building_requirement}`);
    }

    const cost = recruitmentCostForUnit({ troopType, count: unit.count });
    if (PIETY_COST_TROOPS.has(troopType.key)) {
      pietyCost += cost;
    } else {
      moneyCost += cost;
    }
    if (!NO_POOL_TROOPS.has(troopType.key)) {
      troopPoolCost += unit.count;
    }
    resolved.push({ troopTypeKey: troopType.key, troopType, count: unit.count });
  }

  if (user.money < moneyCost) throw new Error('Not enough money for recruitment');
  if (user.piety < pietyCost) throw new Error('Not enough piety for recruitment');
  if (user.troops < troopPoolCost) throw new Error('Not enough draft pool for recruitment');

  user.money -= moneyCost;
  user.piety -= pietyCost;
  user.troops -= troopPoolCost;
  if (metrics) {
    mapInc(metrics.moneySpentByUser, user.id, moneyCost);
    mapInc(metrics.pietySpentByUser, user.id, pietyCost);
    mapInc(metrics.troopsSpentByUser, user.id, troopPoolCost);
    mapInc(metrics.recruitedByUser, user.id, resolved.reduce((sum, unit) => sum + unit.count, 0));
  }

  return resolved;
}

function executeArmyCreate(
  state: SimState,
  user: SimUser,
  provinceId: string,
  name: string | null,
  units: Array<{ troop_type_key: string; count: number }>,
  armyId?: string,
  metrics?: TurnMetrics,
): string {
  const province = state.provinces.get(provinceId);
  if (!province || province.userId !== user.id) throw new Error('Cannot create army outside owned province');
  if (!canRecruitAtProvince(state, province, user.id)) {
    throw new Error('Province must have a recruitment building to create an army here');
  }
  const resolvedUnits = validateAndPayRecruitment(
    state,
    user,
    units.map((unit) => ({ troopTypeKey: unit.troop_type_key, count: unit.count })),
    metrics,
  );
  const id = armyId ?? uuidv4();
  state.armies.set(id, {
    id,
    name,
    userId: user.id,
    provinceId,
    flatUpkeep: 100,
    units: resolvedUnits,
  });
  state.dirtyArmies = true;
  return id;
}

function executeArmyRecruit(
  state: SimState,
  user: SimUser,
  armyId: string,
  units: Array<{ troop_type_key: string; count: number }>,
  metrics?: TurnMetrics,
): void {
  const army = state.armies.get(armyId);
  if (!army || army.userId !== user.id) throw new Error('Army not found');
  const province = state.provinces.get(army.provinceId);
  if (!province || province.userId !== user.id) {
    throw new Error('Army must be stationed in an owned province to recruit');
  }
  if (!canRecruitAtProvince(state, province, user.id)) {
    throw new Error('Province must have a recruitment building to recruit troops here');
  }
  const resolvedUnits = validateAndPayRecruitment(
    state,
    user,
    units.map((unit) => ({ troopTypeKey: unit.troop_type_key, count: unit.count })),
    metrics,
  );
  for (const recruit of resolvedUnits) {
    const existing = army.units.find((unit) => unit.troopTypeKey === recruit.troopTypeKey);
    if (existing) {
      existing.count += recruit.count;
    } else {
      army.units.push(recruit);
    }
  }
  state.dirtyArmies = true;
}

function armiesInProvince(state: SimState, provinceId: string): SimArmy[] {
  return [...state.armies.values()].filter((army) => army.provinceId === provinceId);
}

function deleteArmy(state: SimState, armyId: string): void {
  state.armies.delete(armyId);
  state.dirtyArmies = true;
}

function setProvinceOwner(
  state: SimState,
  province: SimProvince,
  userId: string,
  metrics?: TurnMetrics,
): void {
  if (province.userId === userId) return;
  const previous = province.userId;
  province.userId = userId;
  state.dirtyProvinceIds.add(province.id);
  if (metrics) {
    if (previous) {
      mapInc(metrics.capturedByUser, userId, 1);
    } else {
      mapInc(metrics.colonizedByUser, userId, 1);
    }
  }
}

function canReachByMove(state: SimState, user: SimUser, fromProvinceId: string, toProvinceId: string): boolean {
  const from = state.provinces.get(fromProvinceId);
  if (!from) return false;
  if (from.neighborIds.includes(toProvinceId)) return true;
  if (!from.buildings.some((building) => building.buildingType === BuildingTypes.ROAD)) return false;

  const maxHops = user.completedResearch.includes('military.best_logistics') ? 3 : 2;
  const visited = new Set<string>([from.id]);
  let frontier = [from.id];
  for (let hop = 0; hop < maxHops; hop++) {
    const next: string[] = [];
    for (const currentId of frontier) {
      const current = state.provinces.get(currentId);
      if (!current) continue;
      for (const neighborId of current.neighborIds) {
        if (neighborId === toProvinceId) return true;
        if (visited.has(neighborId)) continue;
        const neighbor = state.provinces.get(neighborId);
        if (!neighbor) continue;
        visited.add(neighborId);
        const hasRoad = neighbor.buildings.some((building) => building.buildingType === BuildingTypes.ROAD);
        if (hasRoad && neighbor.userId === user.id) {
          next.push(neighborId);
        }
      }
    }
    frontier = next;
  }
  return false;
}

function combatArmyAdapter(army: SimArmy) {
  return { units: army.units.map((unit) => ({ count: unit.count, troopType: unit.troopType })) };
}

function applySimCasualties(army: SimArmy, rate: number): number {
  const before = armyTotalTroops(combatArmyAdapter(army));
  applyCasualties(army as any, rate);
  const after = armyTotalTroops(combatArmyAdapter(army));
  army.units = army.units.filter((unit) => unit.count > 0);
  return before - after;
}

function attackPowerWithTechs(army: SimArmy, user: SimUser): number {
  const ctx = { attackingTroops: armyAttackPower(combatArmyAdapter(army)) };
  for (const techKey of user.completedResearch) {
    BATTLE_RESEARCH_EFFECTS[techKey]?.(ctx);
  }
  return ctx.attackingTroops;
}

function executeArmyMove(
  state: SimState,
  user: SimUser,
  armyId: string,
  toProvinceId: string,
  movedArmyIds: Set<string>,
  metrics?: TurnMetrics,
): void {
  if (movedArmyIds.has(armyId)) throw new Error('Army already moved this turn');
  const army = state.armies.get(armyId);
  const target = state.provinces.get(toProvinceId);
  if (!army || army.userId !== user.id) throw new Error('Army not found');
  if (!target) throw new Error('Target province not found');
  if (!canReachByMove(state, user, army.provinceId, toProvinceId)) {
    throw new Error('Target is not reachable');
  }

  const enemyArmies = armiesInProvince(state, toProvinceId).filter((candidate) => candidate.userId !== user.id);
  if (enemyArmies.length === 0) {
    army.provinceId = toProvinceId;
    state.dirtyArmies = true;
    if (target.userId !== user.id) {
      setProvinceOwner(state, target, user.id, metrics);
    }
    movedArmyIds.add(armyId);
    return;
  }

  const attackerPower = attackPowerWithTechs(army, user);
  const defenderBasePower = enemyArmies.reduce((sum, enemy) => sum + armyDefensePower(combatArmyAdapter(enemy)), 0);
  const defenderPower = defenderBasePower * computeBuildModifier(getProvinceBuildings(state, target));
  const defenderUserId = enemyArmies[0].userId;
  let attackerLosses = 0;
  let defenderLosses = 0;

  if (attackerPower > defenderPower) {
    const attackerCasualtyRate = Math.max(CASUALTY_FLOOR, defenderPower / (attackerPower + defenderPower));
    attackerLosses = applySimCasualties(army, attackerCasualtyRate);
    for (const enemy of enemyArmies) {
      defenderLosses += armyTotalTroops(combatArmyAdapter(enemy));
      deleteArmy(state, enemy.id);
    }

    if (armyTotalTroops(combatArmyAdapter(army)) < ARMY_MIN_SIZE) {
      deleteArmy(state, army.id);
    } else {
      army.provinceId = target.id;
      state.dirtyArmies = true;
      setProvinceOwner(state, target, user.id, metrics);
    }

    if (metrics) {
      mapInc(metrics.casualtiesByUser, user.id, attackerLosses);
      mapInc(metrics.casualtiesByUser, defenderUserId, defenderLosses);
      metrics.battles.push({
        winnerId: user.id,
        loserId: defenderUserId,
        provinceId: target.id,
        attackerPower,
        defenderPower,
        attackerLosses,
        defenderLosses,
        captured: target.userId === user.id,
      });
    }
  } else {
    const attackerRate = (defenderPower / (defenderPower + attackerPower)) * 1.4;
    const attackerCasualtyRate = Math.min(0.8, Math.max(CASUALTY_FLOOR, attackerRate));
    attackerLosses = applySimCasualties(army, attackerCasualtyRate);
    if (armyTotalTroops(combatArmyAdapter(army)) < ARMY_MIN_SIZE) {
      deleteArmy(state, army.id);
    }

    const defenderCasualtyRate = Math.max(CASUALTY_FLOOR, (attackerPower / (attackerPower + defenderPower)) * 0.7);
    for (const enemy of enemyArmies) {
      defenderLosses += applySimCasualties(enemy, defenderCasualtyRate);
      if (armyTotalTroops(combatArmyAdapter(enemy)) < ARMY_MIN_SIZE) {
        deleteArmy(state, enemy.id);
      }
    }
    state.dirtyArmies = true;

    if (metrics) {
      mapInc(metrics.casualtiesByUser, user.id, attackerLosses);
      mapInc(metrics.casualtiesByUser, defenderUserId, defenderLosses);
      metrics.battles.push({
        winnerId: defenderUserId,
        loserId: user.id,
        provinceId: target.id,
        attackerPower,
        defenderPower,
        attackerLosses,
        defenderLosses,
        captured: false,
      });
    }
  }

  movedArmyIds.add(armyId);
}

function executeColonize(
  state: SimState,
  user: SimUser,
  provinceId: string,
  metrics?: TurnMetrics,
): void {
  const province = state.provinces.get(provinceId);
  if (!province) throw new Error('Province not found');
  if (province.userId) throw new Error('Province already owned');
  if (user.money < COLONIZE_COST) throw new Error('Not enough money to colonize');
  const ownedIds = new Set(getUserProvinces(state, user.id).map((owned) => owned.id));
  if (!province.neighborIds.some((neighborId) => ownedIds.has(neighborId))) {
    throw new Error('Province is not adjacent to owned land');
  }
  user.money -= COLONIZE_COST;
  setProvinceOwner(state, province, user.id, metrics);
  if (metrics) mapInc(metrics.moneySpentByUser, user.id, COLONIZE_COST);
}

function executeAction(
  state: SimState,
  action: PlannedAction,
  movedArmyIds: Set<string>,
  metrics?: TurnMetrics,
): { success: boolean; error?: string } {
  const user = state.users.get(action.userId);
  if (!user) return { success: false, error: 'User not found' };

  try {
    switch (action.type) {
      case ActionType.RESEARCH:
        executeResearch(state, user, action.data.tech_key, metrics);
        break;
      case ActionType.BUILD:
        executeBuild(state, user, action.data.province_id, action.data.building_type, metrics);
        break;
      case ActionType.UPGRADE:
        executeUpgrade(state, user, action.data.province_id, action.data.province_building_id, metrics);
        break;
      case ActionType.ARMY_CREATE:
        executeArmyCreate(
          state,
          user,
          action.data.province_id,
          action.data.name ?? null,
          action.data.units,
          action.data.army_id,
          metrics,
        );
        break;
      case ActionType.ARMY_RECRUIT:
        executeArmyRecruit(state, user, action.data.army_id, action.data.units, metrics);
        break;
      case ActionType.ARMY_MOVE:
        executeArmyMove(state, user, action.data.army_id, action.data.to_province_id, movedArmyIds, metrics);
        break;
      case ActionType.COLONIZE:
        executeColonize(state, user, action.data.province_id, metrics);
        break;
      default:
        throw new Error(`Unsupported action type ${action.type}`);
    }

    if (metrics) mapInc(metrics.actionsSucceededByUser, action.userId, 1);
    return { success: true };
  } catch (error) {
    if (metrics) mapInc(metrics.actionsFailedByUser, action.userId, 1);
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function disbandWeakArmies(state: SimState, metrics?: TurnMetrics): void {
  for (const army of [...state.armies.values()]) {
    const total = armyTotalTroops(combatArmyAdapter(army));
    if (total < ARMY_MIN_SIZE) {
      if (metrics) {
        mapInc(metrics.casualtiesByUser, army.userId, total);
      }
      deleteArmy(state, army.id);
    }
  }
}

function resolveArmyConflicts(state: SimState, metrics?: TurnMetrics): void {
  const byProvince = new Map<string, SimArmy[]>();
  for (const army of state.armies.values()) {
    const list = byProvince.get(army.provinceId) ?? [];
    list.push(army);
    byProvince.set(army.provinceId, list);
  }

  for (const [provinceId, armies] of byProvince) {
    const users = [...new Set(armies.map((army) => army.userId))];
    if (users.length <= 1) continue;
    const province = state.provinces.get(provinceId);
    if (!province) continue;

    let defenderUserId = province.userId;
    if (!defenderUserId || !armies.some((army) => army.userId === defenderUserId)) {
      defenderUserId = users.sort()[0];
      setProvinceOwner(state, province, defenderUserId, metrics);
    }

    let defenderArmies = armies.filter((army) => army.userId === defenderUserId);
    const attackerGroups = new Map<string, SimArmy[]>();
    for (const army of armies) {
      if (army.userId === defenderUserId) continue;
      const group = attackerGroups.get(army.userId) ?? [];
      group.push(army);
      attackerGroups.set(army.userId, group);
    }

    const orderedAttackers = [...attackerGroups.entries()].sort((a, b) => {
      const aPower = a[1].reduce((sum, army) => sum + armyAttackPower(combatArmyAdapter(army)), 0);
      const bPower = b[1].reduce((sum, army) => sum + armyAttackPower(combatArmyAdapter(army)), 0);
      return bPower - aPower || a[0].localeCompare(b[0]);
    });

    for (const [attackerUserId, attackers] of orderedAttackers) {
      const attackerPower = attackers.reduce((sum, army) => sum + armyAttackPower(combatArmyAdapter(army)), 0);
      const defenderPower = defenderArmies.reduce((sum, army) => sum + armyDefensePower(combatArmyAdapter(army)), 0)
        * computeBuildModifier(getProvinceBuildings(state, province));
      let attackerLosses = 0;
      let defenderLosses = 0;

      if (attackerPower > defenderPower) {
        const attackerCasualtyRate = Math.max(CASUALTY_FLOOR, defenderPower / (attackerPower + defenderPower));
        for (const army of attackers) attackerLosses += applySimCasualties(army, attackerCasualtyRate);
        for (const army of defenderArmies) {
          defenderLosses += armyTotalTroops(combatArmyAdapter(army));
          deleteArmy(state, army.id);
        }
        defenderArmies = attackers.filter((army) => armyTotalTroops(combatArmyAdapter(army)) >= ARMY_MIN_SIZE);
        for (const army of attackers) {
          if (!defenderArmies.includes(army)) deleteArmy(state, army.id);
        }
        setProvinceOwner(state, province, attackerUserId, metrics);
        if (metrics) {
          mapInc(metrics.casualtiesByUser, attackerUserId, attackerLosses);
          mapInc(metrics.casualtiesByUser, defenderUserId, defenderLosses);
          metrics.battles.push({
            winnerId: attackerUserId,
            loserId: defenderUserId,
            provinceId,
            attackerPower,
            defenderPower,
            attackerLosses,
            defenderLosses,
            captured: true,
          });
        }
        defenderUserId = attackerUserId;
      } else {
        const attackerCasualtyRate = Math.min(
          0.8,
          Math.max(CASUALTY_FLOOR, (defenderPower / (defenderPower + attackerPower)) * 1.4),
        );
        for (const army of attackers) {
          attackerLosses += applySimCasualties(army, attackerCasualtyRate);
          if (armyTotalTroops(combatArmyAdapter(army)) < ARMY_MIN_SIZE) deleteArmy(state, army.id);
        }
        const defenderCasualtyRate = Math.max(CASUALTY_FLOOR, (attackerPower / (attackerPower + defenderPower)) * 0.7);
        defenderArmies = defenderArmies.filter((army) => {
          defenderLosses += applySimCasualties(army, defenderCasualtyRate);
          const alive = armyTotalTroops(combatArmyAdapter(army)) >= ARMY_MIN_SIZE;
          if (!alive) deleteArmy(state, army.id);
          return alive;
        });
        if (metrics) {
          mapInc(metrics.casualtiesByUser, attackerUserId, attackerLosses);
          mapInc(metrics.casualtiesByUser, defenderUserId, defenderLosses);
        }
      }
    }
  }
}

function syncProvinceOwnershipWithArmies(state: SimState, metrics?: TurnMetrics): void {
  for (const army of state.armies.values()) {
    const province = state.provinces.get(army.provinceId);
    if (!province) continue;
    if (province.userId !== army.userId) {
      setProvinceOwner(state, province, army.userId, metrics);
    }
  }
}

function postProcessTurn(state: SimState, metrics?: TurnMetrics): void {
  disbandWeakArmies(state, metrics);
  resolveArmyConflicts(state, metrics);
  disbandWeakArmies(state, metrics);
  syncProvinceOwnershipWithArmies(state, metrics);
}

function visibleEnemyArmyIds(state: SimState, userId: string, enemyId: string): Set<string> {
  const owned = getUserProvinces(state, userId);
  const borderIds = new Set<string>();
  for (const province of owned) {
    for (const neighborId of province.neighborIds) borderIds.add(neighborId);
  }
  return new Set(
    getUserArmies(state, enemyId)
      .filter((army) => borderIds.has(army.provinceId))
      .map((army) => army.id),
  );
}

function estimateEnemyPressure(state: SimState, userId: string, enemyId: string): number {
  const visibleIds = visibleEnemyArmyIds(state, userId, enemyId);
  const visiblePower = [...visibleIds]
    .map((id) => state.armies.get(id))
    .filter((army): army is SimArmy => Boolean(army))
    .reduce((sum, army) => sum + armyAttackPower(combatArmyAdapter(army)), 0);
  const enemy = state.users.get(enemyId)!;
  const classThreat = enemy.class === UserClasses.NOBLE
    ? 280
    : enemy.class === UserClasses.HOLY
      ? 260
      : enemy.class === UserClasses.GUILD
        ? 240
        : 150;
  return Math.max(visiblePower, classThreat);
}

function provinceStrategicValue(state: SimState, province: SimProvince, user: SimUser, enemy: SimUser): number {
  const resource = RESOURCE_VALUE[province.resourceType] ?? 40;
  const cap = computeBuildingCap(province.landscape, user.completedResearch);
  const centerDistance = Math.abs(province.row - (WORLD_ROWS - 1) / 2) + Math.abs(province.col - (WORLD_COLS - 1) / 2);
  const enemyCapital = state.provinces.get(enemy.capitalProvinceId)!;
  const enemyDistance = manhattan(province, enemyCapital);
  const ownNeighbors = province.neighborIds.filter((id) => state.provinces.get(id)?.userId === user.id).length;
  const classBonus =
    user.targetClass === UserClasses.NOBLE && province.resourceType === 'stone' ? 45 :
    user.targetClass === UserClasses.GUILD && province.resourceType === 'gold' ? 45 :
    user.targetClass === UserClasses.HOLY && province.resourceType === 'grain' ? 25 :
    0;

  return resource + cap * 12 + ownNeighbors * 15 + classBonus + Math.max(0, 30 - centerDistance * 3) + Math.max(0, 35 - enemyDistance);
}

function manhattan(a: SimProvince, b: SimProvince): number {
  return Math.abs(a.row - b.row) + Math.abs(a.col - b.col);
}

function provinceNaturalCompare(a: SimProvince, b: SimProvince): number {
  return a.row - b.row || a.col - b.col || a.regionId.localeCompare(b.regionId);
}

function orientedProvinceCoords(state: SimState, user: SimUser, province: SimProvince): { row: number; col: number } {
  const capital = state.provinces.get(user.capitalProvinceId);
  if (!capital) return { row: province.row, col: province.col };

  return {
    row: capital.row > (WORLD_ROWS - 1) / 2 ? WORLD_ROWS - 1 - province.row : province.row,
    col: capital.col > (WORLD_COLS - 1) / 2 ? WORLD_COLS - 1 - province.col : province.col,
  };
}

function compareProvinceForUser(state: SimState, user: SimUser, a: SimProvince, b: SimProvince): number {
  const ac = orientedProvinceCoords(state, user, a);
  const bc = orientedProvinceCoords(state, user, b);
  return ac.row - bc.row || ac.col - bc.col || a.regionId.localeCompare(b.regionId);
}

function compareActionsForUser(state: SimState, user: SimUser, a: PlannedAction, b: PlannedAction): number {
  const provinceA = state.provinces.get(a.data.province_id ?? a.data.to_province_id);
  const provinceB = state.provinces.get(b.data.province_id ?? b.data.to_province_id);
  if (provinceA && provinceB) {
    const byProvince = compareProvinceForUser(state, user, provinceA, provinceB);
    if (byProvince !== 0) return byProvince;
  }
  return a.reason.localeCompare(b.reason) || a.id.localeCompare(b.id);
}

function findPath(state: SimState, fromId: string, predicate: (province: SimProvince) => boolean): string[] | null {
  const queue: string[][] = [[fromId]];
  const seen = new Set<string>([fromId]);
  while (queue.length) {
    const path = queue.shift()!;
    const current = state.provinces.get(path[path.length - 1]);
    if (!current) continue;
    if (path.length > 1 && predicate(current)) return path;
    for (const neighborId of current.neighborIds) {
      if (seen.has(neighborId)) continue;
      seen.add(neighborId);
      queue.push([...path, neighborId]);
    }
  }
  return null;
}

function evaluateStateForUser(state: SimState, userId: string, enemyId: string): number {
  const user = state.users.get(userId)!;
  const enemy = state.users.get(enemyId)!;
  const ownProvinces = getUserProvinces(state, userId);
  const enemyProvinces = getUserProvinces(state, enemyId);
  const ownArmies = getUserArmies(state, userId);
  const enemyArmies = getUserArmies(state, enemyId);
  const ownEconomy = computeUserIncomeAndResearch(state, user);
  const enemyEconomy = computeUserIncomeAndResearch(state, enemy);
  const ownUpkeep = computeUserUpkeep(state, user);
  const enemyUpkeep = computeUserUpkeep(state, enemy);
  const ownMilitary = ownArmies.reduce((sum, army) => sum + attackPowerWithTechs(army, user) + armyDefensePower(combatArmyAdapter(army)), 0);
  const enemyMilitary = enemyArmies.reduce((sum, army) => sum + attackPowerWithTechs(army, enemy) + armyDefensePower(combatArmyAdapter(army)), 0);
  const ownCapitalAlive = state.provinces.get(user.capitalProvinceId)?.userId === userId ? 1 : 0;
  const enemyCapitalOwned = state.provinces.get(enemy.capitalProvinceId)?.userId === userId ? 1 : 0;

  return (
    (ownProvinces.length - enemyProvinces.length) * 1000 +
    ((ownEconomy.income - ownUpkeep.moneyUpkeep) - (enemyEconomy.income - enemyUpkeep.moneyUpkeep)) * 8 +
    (ownEconomy.research - enemyEconomy.research) * 120 +
    (user.money - enemy.money) * 0.15 +
    (user.troops - enemy.troops) * 0.12 +
    (user.researchPoints - enemy.researchPoints) * 25 +
    (user.piety - enemy.piety) * 0.2 +
    (ownMilitary - enemyMilitary) * 2.5 +
    user.completedResearch.length * 75 -
    enemy.completedResearch.length * 75 +
    ownCapitalAlive * 900 +
    enemyCapitalOwned * 1400
  );
}

function chooseResearchActions(
  state: SimState,
  user: SimUser,
  enemy: SimUser,
  style: PlanStyle,
  limit: number,
): PlannedAction[] {
  const actions: PlannedAction[] = [];
  for (let i = 0; i < limit; i++) {
    const candidates = [...state.techsByKey.values()]
      .filter((tech) => canResearchTech(state, user, tech))
      .map((tech) => ({ tech, score: scoreTech(state, user, enemy, tech, style) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.tech.key.localeCompare(b.tech.key));

    const best = candidates[0];
    if (!best) break;
    actions.push(makeAction(user.id, ActionType.RESEARCH, { tech_key: best.tech.key }, `research ${best.tech.key}`, best.score));
    executeResearch(state, user, best.tech.key);
  }
  return actions;
}

function scoreTech(state: SimState, user: SimUser, enemy: SimUser, tech: Tech, style: PlanStyle): number {
  if (!user.class && tech.key === CLASS_ROOT_TECH[user.targetClass]) return 100000;
  let score = 0;
  const enemyPressure = estimateEnemyPressure(state, user.id, enemy.id);
  const militaryNeed = enemyPressure > 300 || style === 'military' || style === 'defense';

  const baseScores: Record<string, number> = {
    'economy.surface_mining': ownsResource(state, user.id, ['stone', 'iron', 'gold']) ? 520 : 180,
    'economy.foresting': ownsResource(state, user.id, ['wood']) ? 430 : 160,
    'economy.record_keeping': 500,
    'economy.agriculture': 320,
    'economy.library_studies': 420,
    'economy.crop_rotation': 260,
    'economy.banking': 250,
    'economy.advanced_taxation': 340,
    'economy.monopoly': 440,
    'military.sword_training': 460,
    'military.ranged_units': 370,
    'military.pikemen': 390,
    'military.heavy_cavalry': userHasBuilding(state, user.id, BuildingTypes.ARMORY) ? 430 : 280,
    'military.veteran_officers': 430,
    'military.army_logistics': getUserArmies(state, user.id).length > 0 ? 360 : 160,
    'military.improved_logistics': 180,
    'military.best_logistics': 160,
    'guild.trade_house': 520,
    'holy.temple': 520,
    'holy.warriors_of_god': userHasBuilding(state, user.id, BuildingTypes.TEMPLE) ? 540 : 360,
    'holy.cathedral': 310,
    'noble.knights': userHasBuilding(state, user.id, BuildingTypes.FORT) ? 560 : 390,
    'noble.better_training': 540,
    'noble.better_fortifications': 300,
  };
  score += baseScores[tech.key] ?? 100;
  if (tech.branch === 'economy' && style === 'economy') score *= 1.35;
  if (tech.branch === 'economy' && style === 'expansion') score *= 1.15;
  if (tech.branch === 'military' && militaryNeed) score *= 1.35;
  if (tech.branch === user.targetClass) score *= 1.25;
  if (style === 'defense' && ['military.pikemen', 'military.army_logistics', 'holy.cathedral', 'noble.better_fortifications'].includes(tech.key)) {
    score *= 1.25;
  }
  return score / Math.max(1, tech.cost);
}

function ownsResource(state: SimState, userId: string, resources: string[]): boolean {
  return getUserProvinces(state, userId).some((province) => resources.includes(province.resourceType));
}

function makeAction(
  userId: string,
  type: ActionType,
  data: Record<string, any>,
  reason: string,
  score: number,
): PlannedAction {
  return { id: uuidv4(), userId, type, data, reason, score };
}

function buildActionCandidates(state: SimState, user: SimUser, enemy: SimUser, style: PlanStyle): PlannedAction[] {
  const candidates: PlannedAction[] = [];
  const provinces = getUserProvinces(state, user.id);
  const deployment = deploymentDemand(state, user, enemy);

  for (const province of provinces) {
    for (const building of state.buildingsByType.values()) {
      if (!canBuildInProvince(state, user, province, building)) continue;
      const score = scoreBuilding(state, user, enemy, province, building, style, deployment);
      if (score <= 0) continue;
      candidates.push(makeAction(
        user.id,
        ActionType.BUILD,
        { province_id: province.id, building_type: building.type },
        `build ${building.type} in ${province.regionId}`,
        score,
      ));
    }

    for (const instance of province.buildings) {
      if (!canUpgradeBuilding(state, user, province, instance)) continue;
      const current = state.buildingsByType.get(instance.buildingType)!;
      const target = state.buildingsByType.get(current.upgrade_to!)!;
      const score = scoreBuilding(state, user, enemy, province, target, style, deployment) * 0.9;
      candidates.push(makeAction(
        user.id,
        ActionType.UPGRADE,
        { province_id: province.id, province_building_id: instance.id },
        `upgrade ${current.type} to ${target.type}`,
        score,
      ));
    }
  }

  return candidates.sort((a, b) => b.score - a.score || compareActionsForUser(state, user, a, b));
}

function distanceToNearestRecruitProvince(state: SimState, user: SimUser, from: SimProvince): number | null {
  if (canRecruitAtProvince(state, from, user.id)) return 0;
  const queue: Array<{ id: string; distance: number }> = [{ id: from.id, distance: 0 }];
  const seen = new Set<string>([from.id]);
  while (queue.length) {
    const current = queue.shift()!;
    const province = state.provinces.get(current.id);
    if (!province) continue;
    for (const neighborId of province.neighborIds) {
      if (seen.has(neighborId)) continue;
      const neighbor = state.provinces.get(neighborId);
      if (!neighbor || neighbor.userId !== user.id) continue;
      if (canRecruitAtProvince(state, neighbor, user.id)) {
        return current.distance + 1;
      }
      seen.add(neighborId);
      queue.push({ id: neighborId, distance: current.distance + 1 });
    }
  }
  return null;
}

function isFrontierProvince(state: SimState, user: SimUser, province: SimProvince): boolean {
  return province.userId === user.id && province.neighborIds.some((id) => state.provinces.get(id)?.userId !== user.id);
}

function getFrontierProvinces(state: SimState, user: SimUser): SimProvince[] {
  return getUserProvinces(state, user.id).filter((province) => isFrontierProvince(state, user, province));
}

function getAvailableResourceCount(state: SimState, userId: string, resource: string): number {
  const entry = countOwnedResources(state, userId)[resource];
  return entry ? Math.max(0, entry.produced - entry.used) : 0;
}

function deploymentDemand(
  state: SimState,
  user: SimUser,
  enemy: SimUser,
): DeploymentDemand {
  const frontier = getFrontierProvinces(state, user);
  const recruitSites = getUserProvinces(state, user.id).filter((province) => canRecruitAtProvince(state, province, user.id)).length;
  let farFrontiers = 0;
  let maxRecruitDistance = 0;

  for (const province of frontier) {
    const distance = distanceToNearestRecruitProvince(state, user, province);
    const effectiveDistance = distance ?? FRONTIER_RECRUIT_DISTANCE_GOAL + 4;
    maxRecruitDistance = Math.max(maxRecruitDistance, effectiveDistance);
    if (effectiveDistance > FRONTIER_RECRUIT_DISTANCE_GOAL) {
      farFrontiers++;
    }
  }

  const targetCount = tacticalTargets(state, user, enemy).length;
  const desiredRecruitSites = Math.min(
    MAX_FORWARD_RECRUIT_SITES,
    Math.max(
      1,
      Math.ceil(farFrontiers / 3),
      Math.ceil(targetCount / 9),
      getUserProvinces(state, user.id).length >= 24 ? 2 : 1,
      user.targetClass === UserClasses.NOBLE ? 2 : 1,
    ),
  );
  const missingRecruitSites = Math.max(0, desiredRecruitSites - recruitSites);
  const stoneShortfall = Math.max(0, missingRecruitSites - getAvailableResourceCount(state, user.id, 'stone'));

  return {
    farFrontiers,
    maxRecruitDistance,
    missingRecruitSites,
    stoneShortfall,
  };
}

function scoreBuilding(
  state: SimState,
  user: SimUser,
  enemy: SimUser,
  province: SimProvince,
  building: Building,
  style: PlanStyle,
  deployment: DeploymentDemand,
): number {
  const cost = Math.max(1, parseNumber(building.cost));
  let perTurn = parseNumber(building.income) - parseNumber(building.upkeep);
  if (building.type === BuildingTypes.MINE) {
    perTurn = (MINE_INCOME_BY_RESOURCE[province.resourceType] ?? 0) - parseNumber(building.upkeep);
    if (province.resourceType === 'stone' && deployment.stoneShortfall > 0) {
      perTurn += (
        900 +
        deployment.stoneShortfall * 250 +
        deployment.farFrontiers * 80 +
        Math.min(900, deployment.maxRecruitDistance * 120) +
        (user.targetClass === UserClasses.NOBLE ? 250 : 0)
      );
    }
  }
  if (building.type === BuildingTypes.FORESTRY) perTurn = 75;
  if (building.type === BuildingTypes.LIBRARY) perTurn = 140;
  if (building.type === BuildingTypes.BARRACKS) perTurn = style === 'military' || style === 'defense' ? 220 : 120;
  if (building.type === BuildingTypes.TEMPLE) perTurn = user.targetClass === UserClasses.HOLY ? 260 : 40;
  if (building.type === BuildingTypes.CATHEDRAL) perTurn = user.targetClass === UserClasses.HOLY ? 360 : 80;
  if (building.type === BuildingTypes.TRADE_HOUSE) perTurn = user.targetClass === UserClasses.GUILD ? 340 : 100;
  if (building.type === BuildingTypes.FORT) perTurn = user.targetClass === UserClasses.NOBLE ? 280 : 130;
  if (building.type === BuildingTypes.CASTLE) perTurn = user.targetClass === UserClasses.NOBLE ? 340 : 160;
  if (building.type === BuildingTypes.ARMORY) perTurn = 210;
  if (building.type === BuildingTypes.ROAD) perTurn = style === 'expansion' || style === 'military' ? 90 : 20;

  const frontier = province.neighborIds.some((id) => state.provinces.get(id)?.userId !== user.id);
  if (frontier && [BuildingTypes.FORT, BuildingTypes.CASTLE, BuildingTypes.CATHEDRAL, BuildingTypes.ROAD].includes(building.type)) {
    perTurn += 100;
  }
  if (frontier && building.can_recruit && !canRecruitAtProvince(state, province, user.id)) {
    const recruitDistance = distanceToNearestRecruitProvince(state, user, province);
    const openNeighborCount = province.neighborIds.filter((id) => state.provinces.get(id)?.userId !== user.id).length;
    perTurn += (
      2200 +
      openNeighborCount * 120 +
      (deployment.missingRecruitSites > 0 ? 650 : 0) +
      (recruitDistance == null ? 900 : Math.min(1000, recruitDistance * 220))
    );
  }
  if (style === 'economy' && [BuildingTypes.MINE, BuildingTypes.FORESTRY, BuildingTypes.GARDEN, BuildingTypes.BAZAAR, BuildingTypes.MARKET, BuildingTypes.LIBRARY].includes(building.type)) {
    perTurn *= 1.25;
  }
  if (style === 'defense' && [BuildingTypes.FORT, BuildingTypes.CASTLE, BuildingTypes.CATHEDRAL].includes(building.type)) {
    perTurn *= 1.35;
  }
  if (style === 'military' && [BuildingTypes.BARRACKS, BuildingTypes.ARMORY, BuildingTypes.FORT, BuildingTypes.TEMPLE, BuildingTypes.TRADE_HOUSE].includes(building.type)) {
    perTurn *= 1.25;
  }

  return (perTurn * 100) / cost + provinceStrategicValue(state, province, user, enemy) * 0.1;
}

function colonizeCandidates(state: SimState, user: SimUser, enemy: SimUser): PlannedAction[] {
  const ownedIds = new Set(getUserProvinces(state, user.id).map((province) => province.id));
  const seen = new Set<string>();
  const candidates: PlannedAction[] = [];
  for (const province of getUserProvinces(state, user.id)) {
    for (const neighborId of province.neighborIds) {
      if (seen.has(neighborId)) continue;
      seen.add(neighborId);
      const neighbor = state.provinces.get(neighborId);
      if (!neighbor || neighbor.userId || ownedIds.has(neighbor.id)) continue;
      const score = provinceStrategicValue(state, neighbor, user, enemy) - COLONIZE_COST * 0.08;
      candidates.push(makeAction(
        user.id,
        ActionType.COLONIZE,
        { province_id: neighbor.id },
        `money colonize ${neighbor.regionId}`,
        score,
      ));
    }
  }
  return candidates.sort((a, b) => b.score - a.score || compareActionsForUser(state, user, a, b));
}

function bestRecruitMix(
  state: SimState,
  user: SimUser,
  role: 'attack' | 'defense' | 'colonize',
  maxCount: number,
): Array<{ troop_type_key: string; count: number }> {
  const legal = [...state.troopTypesByKey.values()].filter((troopType) => {
    const requiredClass = CLASS_RESTRICTED_TROOPS[troopType.key];
    if (requiredClass && user.class !== requiredClass) return false;
    if (troopType.tech_requirement && !user.completedResearch.includes(troopType.tech_requirement)) return false;
    if (troopType.building_requirement && !userHasBuilding(state, user.id, troopType.building_requirement)) return false;
    return true;
  });
  if (!legal.length || maxCount < ARMY_MIN_SIZE) return [];

  if (role === 'colonize') {
    const peasants = legal.find((troopType) => troopType.key === 'peasants') ?? legal[0];
    return [{ troop_type_key: peasants.key, count: ARMY_MIN_SIZE }];
  }

  const scored = legal
    .map((troopType) => {
      const classBoost =
        troopType.key === 'noble_knights' || troopType.key === 'paladins' || troopType.key === 'mercenaries'
          ? 1.35
          : 1;
      const power = role === 'attack'
        ? troopType.attack * 1.4 + troopType.defense * 0.6
        : troopType.defense * 1.4 + troopType.attack * 0.6;
      const cost = Math.max(1, troopType.cost_per_100 + troopType.upkeep_per_100 * 0.25);
      return { troopType, score: (power * classBoost * 100) / cost };
    })
    .sort((a, b) => b.score - a.score || a.troopType.key.localeCompare(b.troopType.key));

  const main = scored[0].troopType;
  const secondary = scored[1]?.troopType;
  const rounded = Math.max(ARMY_MIN_SIZE, Math.floor(maxCount / 100) * 100);
  if (!secondary || rounded < 300) {
    return [{ troop_type_key: main.key, count: rounded }];
  }

  const mainCount = Math.floor((rounded * 0.7) / 100) * 100;
  const secondCount = rounded - mainCount;
  return [
    { troop_type_key: main.key, count: mainCount },
    { troop_type_key: secondary.key, count: secondCount },
  ].filter((entry) => entry.count >= ARMY_MIN_SIZE);
}

function nonOwnedComponentSize(state: SimState, userId: string, startId: string): number {
  const start = state.provinces.get(startId);
  if (!start || start.userId === userId) return 0;

  const seen = new Set<string>([startId]);
  const queue = [startId];
  while (queue.length) {
    const current = state.provinces.get(queue.shift()!);
    if (!current) continue;
    for (const neighborId of current.neighborIds) {
      if (seen.has(neighborId)) continue;
      const neighbor = state.provinces.get(neighborId);
      if (!neighbor || neighbor.userId === userId) continue;
      seen.add(neighborId);
      queue.push(neighborId);
    }
  }
  return seen.size;
}

function targetPriority(state: SimState, user: SimUser, enemy: SimUser, province: SimProvince): number {
  const ownNeighborCount = province.neighborIds.filter((id) => state.provinces.get(id)?.userId === user.id).length;
  const componentSize = nonOwnedComponentSize(state, user.id, province.id);
  const enemyCapital = state.provinces.get(enemy.capitalProvinceId)!;
  const componentBonus = componentSize > 0 ? Math.max(0, 40 - componentSize) * 8 : 0;
  const ownerBonus = province.userId === enemy.id ? 900 : 280;
  const capitalBonus = province.id === enemy.capitalProvinceId ? 1000 : 0;

  return (
    ownerBonus +
    capitalBonus +
    ownNeighborCount * 120 +
    componentBonus +
    provinceStrategicValue(state, province, user, enemy) +
    Math.max(0, 60 - manhattan(province, enemyCapital) * 4)
  );
}

function tacticalTargets(state: SimState, user: SimUser, enemy: SimUser): SimProvince[] {
  const targetsById = new Map<string, SimProvince>();
  for (const province of getUserProvinces(state, user.id)) {
    for (const neighborId of province.neighborIds) {
      const neighbor = state.provinces.get(neighborId);
      if (!neighbor || neighbor.userId === user.id) continue;
      targetsById.set(neighbor.id, neighbor);
    }
  }

  return [...targetsById.values()].sort((a, b) =>
    targetPriority(state, user, enemy, b) - targetPriority(state, user, enemy, a) ||
    compareProvinceForUser(state, user, a, b),
  );
}

function sortedNeighborIdsForUser(state: SimState, user: SimUser, province: SimProvince): string[] {
  return [...province.neighborIds].sort((a, b) => {
    const pa = state.provinces.get(a);
    const pb = state.provinces.get(b);
    if (!pa || !pb) return a.localeCompare(b);
    return compareProvinceForUser(state, user, pa, pb);
  });
}

function findOwnedPathToProvince(
  state: SimState,
  user: SimUser,
  fromId: string,
  targetId: string,
): string[] | null {
  if (fromId === targetId) return [fromId];

  const queue: string[][] = [[fromId]];
  const seen = new Set<string>([fromId]);
  while (queue.length) {
    const path = queue.shift()!;
    const current = state.provinces.get(path[path.length - 1]);
    if (!current) continue;
    for (const neighborId of sortedNeighborIdsForUser(state, user, current)) {
      if (seen.has(neighborId)) continue;
      const neighbor = state.provinces.get(neighborId);
      if (!neighbor) continue;
      if (neighborId === targetId) return [...path, neighborId];
      if (neighbor.userId !== user.id) continue;
      seen.add(neighborId);
      queue.push([...path, neighborId]);
    }
  }
  return null;
}

function chooseRecruitProvince(
  state: SimState,
  user: SimUser,
  enemy: SimUser,
  preferredTarget: SimProvince | null,
): SimProvince | null {
  const recruitProvinces = getUserProvinces(state, user.id)
    .filter((province) => canRecruitAtProvince(state, province, user.id));
  if (!recruitProvinces.length) return null;

  return recruitProvinces.sort((a, b) => {
    const targetDistanceA = preferredTarget ? manhattan(a, preferredTarget) : 0;
    const targetDistanceB = preferredTarget ? manhattan(b, preferredTarget) : 0;
    const frontierA = a.neighborIds.some((id) => state.provinces.get(id)?.userId !== user.id) ? 1 : 0;
    const frontierB = b.neighborIds.some((id) => state.provinces.get(id)?.userId !== user.id) ? 1 : 0;
    return (
      targetDistanceA - targetDistanceB ||
      frontierB - frontierA ||
      provinceStrategicValue(state, b, user, enemy) - provinceStrategicValue(state, a, user, enemy) ||
      compareProvinceForUser(state, user, a, b)
    );
  })[0];
}

function coordinatedMoveCandidates(
  state: SimState,
  user: SimUser,
  enemy: SimUser,
  style: PlanStyle,
  atWar: boolean,
): PlannedAction[] {
  const targets = tacticalTargets(state, user, enemy);
  if (!targets.length) return [];

  const targetAssignments = new Map<string, number>();
  const armies = getUserArmies(state, user.id)
    .sort((a, b) =>
      armyTotalTroops(combatArmyAdapter(b)) - armyTotalTroops(combatArmyAdapter(a)) ||
      (state.provinces.get(a.provinceId) && state.provinces.get(b.provinceId)
        ? compareProvinceForUser(state, user, state.provinces.get(a.provinceId)!, state.provinces.get(b.provinceId)!)
        : a.id.localeCompare(b.id)),
    );
  const candidates: PlannedAction[] = [];

  for (const army of armies) {
    const armyProvince = state.provinces.get(army.provinceId);
    if (!armyProvince) continue;

    let best: { target: SimProvince; path: string[]; score: number } | null = null;
    for (const target of targets) {
      const assigned = targetAssignments.get(target.id) ?? 0;
      const enemyArmies = armiesInProvince(state, target.id).filter((candidate) => candidate.userId !== user.id);
      const requiredSlots = enemyArmies.length > 0 ? 3 : 1;
      if (assigned >= requiredSlots) continue;

      const path = findOwnedPathToProvince(state, user, army.provinceId, target.id);
      if (!path || path.length < 2) continue;

      if (path.length === 2 && enemyArmies.length > 0) {
        const defenderPower = enemyArmies.reduce((sum, defender) => sum + armyDefensePower(combatArmyAdapter(defender)), 0)
          * computeBuildModifier(getProvinceBuildings(state, target));
        if (attackPowerWithTechs(army, user) <= defenderPower) {
          continue;
        }
      }

      const score = (
        780 +
        targetPriority(state, user, enemy, target) -
        path.length * 18 +
        (atWar ? 220 : 0) +
        (style === 'military' ? 120 : 0)
      );
      if (!best || score > best.score || (score === best.score && compareProvinceForUser(state, user, target, best.target) < 0)) {
        best = { target, path, score };
      }
    }

    if (!best) continue;
    targetAssignments.set(best.target.id, (targetAssignments.get(best.target.id) ?? 0) + 1);
    candidates.push(makeAction(
      user.id,
      ActionType.ARMY_MOVE,
      { army_id: army.id, to_province_id: best.path[1] },
      `coordinated move toward ${best.target.regionId}`,
      best.score,
    ));
  }

  return candidates;
}

function armyActionCandidates(state: SimState, user: SimUser, enemy: SimUser, style: PlanStyle): PlannedAction[] {
  const candidates: PlannedAction[] = [];
  const armies = getUserArmies(state, user.id);
  const enemyCapital = state.provinces.get(enemy.capitalProvinceId)!;
  const unownedCount = [...state.provinces.values()].filter((province) => !province.userId).length;
  const hasEnemyBorder = getUserProvinces(state, user.id).some((province) =>
    province.neighborIds.some((id) => state.provinces.get(id)?.userId === enemy.id),
  );
  const atWar = unownedCount === 0 || hasEnemyBorder;
  candidates.push(...coordinatedMoveCandidates(state, user, enemy, style, atWar));

  for (const army of armies) {
    const province = state.provinces.get(army.provinceId);
    if (!province) continue;
    const total = armyTotalTroops(combatArmyAdapter(army));
    for (const neighborId of province.neighborIds) {
      const neighbor = state.provinces.get(neighborId);
      if (!neighbor || neighbor.userId === user.id) continue;
      const enemyArmies = armiesInProvince(state, neighborId).filter((candidate) => candidate.userId !== user.id);
      let score = provinceStrategicValue(state, neighbor, user, enemy);
      if (enemyArmies.length > 0) {
        const defenderPower = enemyArmies.reduce((sum, defender) => sum + armyDefensePower(combatArmyAdapter(defender)), 0)
          * computeBuildModifier(getProvinceBuildings(state, neighbor));
        const attackerPower = attackPowerWithTechs(army, user);
        if (attackerPower <= defenderPower) continue;
        score += 600 + (attackerPower - defenderPower);
      } else if (neighbor.userId === enemy.id) {
        score += 500;
      } else {
        score += total <= 250 ? 300 : 120;
      }
      if (style === 'military' && neighbor.userId === enemy.id) score *= 1.35;
      if (style === 'expansion' && !neighbor.userId) score *= 1.25;
      candidates.push(makeAction(
        user.id,
        ActionType.ARMY_MOVE,
        { army_id: army.id, to_province_id: neighbor.id },
        `move ${army.name ?? army.id} to ${neighbor.regionId}`,
        score,
      ));
    }

    if (!province.neighborIds.some((id) => state.provinces.get(id)?.userId !== user.id)) {
      const target = tacticalTargets(state, user, enemy)[0] ?? enemyCapital;
      const pathToTarget = findOwnedPathToProvince(state, user, army.provinceId, target.id);
      if (pathToTarget && pathToTarget.length > 1) {
        const nextStep = state.provinces.get(pathToTarget[1])!;
        candidates.push(makeAction(
          user.id,
          ActionType.ARMY_MOVE,
          { army_id: army.id, to_province_id: nextStep.id },
          `advance toward ${enemy.login}`,
          style === 'military' ? 260 : 150,
        ));
      }
    }
  }

  const owned = getUserProvinces(state, user.id);
  const frontier = owned
    .filter((province) => province.neighborIds.some((id) => state.provinces.get(id)?.userId !== user.id))
    .sort((a, b) =>
      provinceStrategicValue(state, b, user, enemy) - provinceStrategicValue(state, a, user, enemy) ||
      compareProvinceForUser(state, user, a, b),
    );
  const preferredTarget = tacticalTargets(state, user, enemy)[0] ?? null;
  const createProvince = chooseRecruitProvince(state, user, enemy, preferredTarget);
  if (createProvince) {
    const pressure = estimateEnemyPressure(state, user.id, enemy.id);
    const existingTroops = armies.reduce((sum, army) => sum + armyTotalTroops(combatArmyAdapter(army)), 0);
    const desired = style === 'military' || style === 'defense' || atWar
      ? Math.min(user.troops, Math.max(500, Math.ceil((pressure + 650) / 100) * 100))
      : existingTroops < owned.length * 80
        ? ARMY_MIN_SIZE
        : 0;
    if (desired >= ARMY_MIN_SIZE) {
      const role = style === 'defense' ? 'defense' : style === 'expansion' && !atWar ? 'colonize' : 'attack';
      const units = bestRecruitMix(state, user, role, desired);
      if (units.length) {
        candidates.push(makeAction(
          user.id,
          ActionType.ARMY_CREATE,
          {
            army_id: uuidv4(),
            province_id: createProvince.id,
            name: `${style}-${owned.length}`,
            units,
          },
          `create ${role} army at ${createProvince.regionId}`,
          (atWar ? 850 : 0) + (style === 'military' ? 520 : style === 'expansion' ? 420 : 300),
        ));
      }
    }
  }

  for (const army of armies) {
    const pressure = estimateEnemyPressure(state, user.id, enemy.id);
    const current = armyTotalTroops(combatArmyAdapter(army));
    const desiredExtra = style === 'military' || style === 'defense' || atWar
      ? Math.max(0, Math.min(user.troops, Math.ceil((pressure - current + (atWar ? 900 : 300)) / 100) * 100))
      : 0;
    if (desiredExtra >= ARMY_MIN_SIZE) {
      const units = bestRecruitMix(state, user, style === 'defense' ? 'defense' : 'attack', desiredExtra);
      if (units.length) {
        candidates.push(makeAction(
          user.id,
          ActionType.ARMY_RECRUIT,
          { army_id: army.id, units },
          `reinforce ${army.name ?? army.id}`,
          (atWar ? 700 : 360) + desiredExtra * 0.3,
        ));
      }
    }
  }

  return candidates.sort((a, b) => b.score - a.score || compareActionsForUser(state, user, a, b));
}

function tryAddDraftAction(
  draft: SimState,
  actions: PlannedAction[],
  action: PlannedAction,
  movedArmyIds: Set<string>,
): boolean {
  if (actions.length >= MAX_ACTIONS_PER_USER) return false;
  const result = executeAction(draft, action, movedArmyIds);
  if (!result.success) return false;
  actions.push(action);
  return true;
}

function buildCandidatePlan(
  state: SimState,
  userId: string,
  enemyId: string,
  style: PlanStyle,
): CandidatePlan {
  const draft = cloneState(state);
  const user = draft.users.get(userId)!;
  const enemy = draft.users.get(enemyId)!;
  const movedArmyIds = new Set<string>();
  const actions: PlannedAction[] = [];

  for (const action of chooseResearchActions(draft, user, enemy, style, style === 'economy' ? 2 : 1)) {
    actions.push(action);
  }

  const orderedPools: PlannedAction[][] = [];
  if (style === 'military') {
    orderedPools.push(armyActionCandidates(draft, user, enemy, style), buildActionCandidates(draft, user, enemy, style), colonizeCandidates(draft, user, enemy));
  } else if (style === 'expansion') {
    orderedPools.push(armyActionCandidates(draft, user, enemy, style), colonizeCandidates(draft, user, enemy), buildActionCandidates(draft, user, enemy, style));
  } else if (style === 'defense') {
    orderedPools.push(buildActionCandidates(draft, user, enemy, style), armyActionCandidates(draft, user, enemy, style), colonizeCandidates(draft, user, enemy));
  } else {
    orderedPools.push(buildActionCandidates(draft, user, enemy, style), armyActionCandidates(draft, user, enemy, style), colonizeCandidates(draft, user, enemy));
  }

  let added = true;
  while (added && actions.length < MAX_ACTIONS_PER_USER) {
    added = false;
    for (const pool of orderedPools) {
      while (pool.length) {
        const next = pool.shift()!;
        if (tryAddDraftAction(draft, actions, next, movedArmyIds)) {
          added = true;
          break;
        }
      }
      if (actions.length >= MAX_ACTIONS_PER_USER) break;
    }
  }

  const score = actions.reduce((sum, action) => sum + action.score, 0);
  return { style, actions, score, worstCaseScore: Number.NEGATIVE_INFINITY };
}

function executeInterleavedPlans(
  state: SimState,
  firstUserId: string,
  secondUserId: string,
  firstActions: PlannedAction[],
  secondActions: PlannedAction[],
  metrics?: TurnMetrics,
  actionLog?: string[],
): void {
  const movedArmyIds = new Set<string>();
  const max = Math.max(firstActions.length, secondActions.length);
  for (let i = 0; i < max; i++) {
    const pairFirst = i % 2 === 0 ? firstUserId : secondUserId;
    const ordered = pairFirst === firstUserId
      ? [firstActions[i], secondActions[i]]
      : [secondActions[i], firstActions[i]];

    for (const action of ordered) {
      if (!action) continue;
      const result = executeAction(state, action, movedArmyIds, metrics);
      if (actionLog) {
        const user = state.users.get(action.userId);
        actionLog.push(
          `[${user?.login ?? action.userId}] ${action.type} ${JSON.stringify(action.data)} -> ${result.success ? 'OK' : `FAIL: ${result.error}`} | ${action.reason}`,
        );
      }
    }
  }
}

function choosePlansByMinimax(
  state: SimState,
  westUserId: string,
  eastUserId: string,
  firstMoverId: string,
): { west: CandidatePlan; east: CandidatePlan } {
  const styles: PlanStyle[] = ['balanced', 'expansion', 'economy', 'military', 'defense'];
  const westPlans = styles
    .map((style) => buildCandidatePlan(state, westUserId, eastUserId, style))
    .sort((a, b) => b.score - a.score)
    .slice(0, EVAL_PLAN_LIMIT);
  const eastPlans = styles
    .map((style) => buildCandidatePlan(state, eastUserId, westUserId, style))
    .sort((a, b) => b.score - a.score)
    .slice(0, EVAL_PLAN_LIMIT);

  const evaluatePair = (westPlan: CandidatePlan, eastPlan: CandidatePlan): { west: number; east: number } => {
    const projected = cloneState(state);
    const westFirst = firstMoverId === westUserId;
    executeInterleavedPlans(
      projected,
      westFirst ? westUserId : eastUserId,
      westFirst ? eastUserId : westUserId,
      westFirst ? westPlan.actions : eastPlan.actions,
      westFirst ? eastPlan.actions : westPlan.actions,
    );
    postProcessTurn(projected);
    return {
      west: evaluateStateForUser(projected, westUserId, eastUserId),
      east: evaluateStateForUser(projected, eastUserId, westUserId),
    };
  };

  for (const westPlan of westPlans) {
    westPlan.worstCaseScore = Math.min(...eastPlans.map((eastPlan) => evaluatePair(westPlan, eastPlan).west));
  }
  for (const eastPlan of eastPlans) {
    eastPlan.worstCaseScore = Math.min(...westPlans.map((westPlan) => evaluatePair(westPlan, eastPlan).east));
  }

  westPlans.sort((a, b) => b.worstCaseScore - a.worstCaseScore || b.score - a.score);
  eastPlans.sort((a, b) => b.worstCaseScore - a.worstCaseScore || b.score - a.score);

  return { west: westPlans[0], east: eastPlans[0] };
}

function ownedCounts(state: SimState): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const province of state.provinces.values()) {
    if (province.userId) counts[province.userId] = (counts[province.userId] ?? 0) + 1;
  }
  return counts;
}

function winnerId(state: SimState): string | null {
  const counts = ownedCounts(state);
  for (const [userId, count] of Object.entries(counts)) {
    if (count === TOTAL_PROVINCES) return userId;
  }
  return null;
}

function assessBalance(
  state: SimState,
  westUserId: string,
  eastUserId: string,
  winner: string | null,
): BalanceAssessment {
  const counts = ownedCounts(state);
  const westCount = counts[westUserId] ?? 0;
  const eastCount = counts[eastUserId] ?? 0;
  const provinceGap = Math.abs(westCount - eastCount);
  const provinceGapPercent = provinceGap / TOTAL_PROVINCES;
  const advantageUserId = provinceGap === 0
    ? null
    : westCount > eastCount
      ? westUserId
      : eastUserId;

  return {
    balanced: !winner && provinceGapPercent <= BALANCE_PROVINCE_GAP_THRESHOLD,
    advantageUserId: winner ?? advantageUserId,
    provinceGap,
    provinceGapPercent,
    thresholdPercent: BALANCE_PROVINCE_GAP_THRESHOLD,
  };
}

function snapshotTurn(state: SimState, tick: number, westUserId: string, eastUserId: string): TurnSnapshot {
  const westScore = evaluateStateForUser(state, westUserId, eastUserId);
  const eastScore = evaluateStateForUser(state, eastUserId, westUserId);
  const counts = ownedCounts(state);
  const lead = westScore === eastScore ? null : westScore > eastScore ? westUserId : eastUserId;
  return {
    tick,
    leadUserId: lead,
    leadScore: Math.abs(westScore - eastScore),
    scoreByUser: {
      [westUserId]: westScore,
      [eastUserId]: eastScore,
    },
    ownedByUser: {
      [westUserId]: counts[westUserId] ?? 0,
      [eastUserId]: counts[eastUserId] ?? 0,
    },
  };
}

function summarizeUser(state: SimState, userId: string): any {
  const user = state.users.get(userId)!;
  const income = computeUserIncomeAndResearch(state, user);
  const upkeep = computeUserUpkeep(state, user);
  const armies = getUserArmies(state, userId);
  return {
    login: user.login,
    targetClass: user.targetClass,
    class: user.class,
    provinces: getUserProvinces(state, userId).length,
    money: Math.round(user.money),
    piety: Math.round(user.piety),
    troops: Math.round(user.troops),
    researchPoints: Math.round(user.researchPoints),
    completedResearch: user.completedResearch,
    projectedIncome: income.income - upkeep.moneyUpkeep,
    projectedResearch: income.research,
    armies: armies.length,
    armyTroops: armies.reduce((sum, army) => sum + armyTotalTroops(combatArmyAdapter(army)), 0),
    armyAttackPower: armies.reduce((sum, army) => sum + attackPowerWithTechs(army, user), 0),
    armyDefensePower: armies.reduce((sum, army) => sum + armyDefensePower(combatArmyAdapter(army)), 0),
  };
}

function chooseGamechanger(
  snapshots: TurnSnapshot[],
  events: string[],
  winner: string | null,
  balance: BalanceAssessment,
): string {
  if (!snapshots.length) return events[0] ?? 'No decisive event detected.';
  let bestDelta = 0;
  let bestTick = snapshots[0].tick;
  for (let i = 1; i < snapshots.length; i++) {
    const prev = snapshots[i - 1];
    const current = snapshots[i];
    if (winner && current.leadUserId !== winner) continue;
    const delta = current.leadScore - prev.leadScore;
    if (delta > bestDelta) {
      bestDelta = delta;
      bestTick = current.tick;
    }
  }
  const nearbyEvent = events.find((event) => event.includes(`turn ${bestTick}`)) ?? events[events.length - 1];
  if (winner) {
    return nearbyEvent
      ? `Largest winner swing happened near turn ${bestTick}: ${nearbyEvent}`
      : `Largest winner swing happened near turn ${bestTick}, score delta ${bestDelta.toFixed(1)}.`;
  }
  if (!balance.balanced) {
    return `No full-map victory before the tick cap, but province gap is ${(balance.provinceGapPercent * 100).toFixed(1)}%, above the ${(balance.thresholdPercent * 100).toFixed(1)}% balance threshold.`;
  }
  return `No full-map victory before the tick cap and province gap is ${(balance.provinceGapPercent * 100).toFixed(1)}%, within the ${(balance.thresholdPercent * 100).toFixed(1)}% balance threshold.`;
}

function turnStatsRow(
  state: SimState,
  westUserId: string,
  eastUserId: string,
  metrics: TurnMetrics,
): string[] {
  const west = state.users.get(westUserId)!;
  const east = state.users.get(eastUserId)!;
  const counts = ownedCounts(state);
  const westArmies = getUserArmies(state, westUserId);
  const eastArmies = getUserArmies(state, eastUserId);
  const westIncome = computeUserIncomeAndResearch(state, west);
  const eastIncome = computeUserIncomeAndResearch(state, east);
  const westUpkeep = computeUserUpkeep(state, west);
  const eastUpkeep = computeUserUpkeep(state, east);

  return [
    metrics.tick,
    state.users.get(metrics.firstMoverId)?.login ?? metrics.firstMoverId,
    counts[westUserId] ?? 0,
    counts[eastUserId] ?? 0,
    Math.round(west.money),
    Math.round(east.money),
    Math.round(west.troops),
    Math.round(east.troops),
    Math.round(west.piety),
    Math.round(east.piety),
    Math.round(west.researchPoints),
    Math.round(east.researchPoints),
    west.completedResearch.length,
    east.completedResearch.length,
    westIncome.income - westUpkeep.moneyUpkeep,
    eastIncome.income - eastUpkeep.moneyUpkeep,
    westIncome.research,
    eastIncome.research,
    westArmies.length,
    eastArmies.length,
    westArmies.reduce((sum, army) => sum + armyTotalTroops(combatArmyAdapter(army)), 0),
    eastArmies.reduce((sum, army) => sum + armyTotalTroops(combatArmyAdapter(army)), 0),
    metrics.colonizedByUser.get(westUserId) ?? 0,
    metrics.colonizedByUser.get(eastUserId) ?? 0,
    metrics.capturedByUser.get(westUserId) ?? 0,
    metrics.capturedByUser.get(eastUserId) ?? 0,
    metrics.buildingsBuiltByUser.get(westUserId) ?? 0,
    metrics.buildingsBuiltByUser.get(eastUserId) ?? 0,
    metrics.buildingsUpgradedByUser.get(westUserId) ?? 0,
    metrics.buildingsUpgradedByUser.get(eastUserId) ?? 0,
    metrics.recruitedByUser.get(westUserId) ?? 0,
    metrics.recruitedByUser.get(eastUserId) ?? 0,
    metrics.casualtiesByUser.get(westUserId) ?? 0,
    metrics.casualtiesByUser.get(eastUserId) ?? 0,
    metrics.moneySpentByUser.get(westUserId) ?? 0,
    metrics.moneySpentByUser.get(eastUserId) ?? 0,
    metrics.actionsSucceededByUser.get(westUserId) ?? 0,
    metrics.actionsSucceededByUser.get(eastUserId) ?? 0,
    metrics.actionsFailedByUser.get(westUserId) ?? 0,
    metrics.actionsFailedByUser.get(eastUserId) ?? 0,
    metrics.battles.length,
  ].map(String);
}

function statsHeader(): string[] {
  return [
    'tick',
    'first_mover',
    'west_provinces',
    'east_provinces',
    'west_money',
    'east_money',
    'west_troops_pool',
    'east_troops_pool',
    'west_piety',
    'east_piety',
    'west_research_points',
    'east_research_points',
    'west_completed_research',
    'east_completed_research',
    'west_net_income',
    'east_net_income',
    'west_research_income',
    'east_research_income',
    'west_armies',
    'east_armies',
    'west_army_troops',
    'east_army_troops',
    'west_colonized',
    'east_colonized',
    'west_captured',
    'east_captured',
    'west_buildings_built',
    'east_buildings_built',
    'west_buildings_upgraded',
    'east_buildings_upgraded',
    'west_recruited',
    'east_recruited',
    'west_casualties',
    'east_casualties',
    'west_money_spent',
    'east_money_spent',
    'west_actions_ok',
    'east_actions_ok',
    'west_actions_failed',
    'east_actions_failed',
    'battles',
  ];
}

async function waitIfPaused(): Promise<void> {
  let announced = false;
  while (readSimulationControlState().paused) {
    if (!announced) {
      console.log('Simulation paused by web login. Logout resumes it.');
      announced = true;
    }
    await sleep(500);
  }
}

async function syncStateToDb(manager: EntityManager, state: SimState, force = false): Promise<void> {
  for (const user of state.users.values()) {
    await manager.update(User, user.id, {
      country_name: user.countryName,
      color: user.color,
      role: user.role,
      is_new: false,
      money: Math.round(user.money),
      piety: Math.round(user.piety),
      troops: Math.round(user.troops),
      research_points: Math.round(user.researchPoints),
      completed_research: user.completedResearch,
      class: user.class,
    });
  }

  const provinceIds = force ? [...state.provinces.keys()] : [...state.dirtyProvinceIds];
  for (const provinceId of provinceIds) {
    const province = state.provinces.get(provinceId)!;
    await manager.update(Province, provinceId, {
      user_id: province.userId,
      local_troops: province.localTroops,
    });
  }
  state.dirtyProvinceIds.clear();

  if (force || state.dirtyBuildings) {
    await manager.query('DELETE FROM `province_building`');
    const rows = [...state.provinces.values()].flatMap((province) =>
      province.buildings.map((instance) => ({
        id: instance.id,
        province_id: province.id,
        building_id: state.buildingsByType.get(instance.buildingType)!.id,
      })),
    );
    if (rows.length) {
      await manager.insert(ProvinceBuilding, rows as any[]);
    }
    state.dirtyBuildings = false;
  }

  if (force || state.dirtyArmies) {
    await manager.query('DELETE FROM `army_units`');
    await manager.query('DELETE FROM `armies`');
    const armyRows = [...state.armies.values()].map((army) => ({
      id: army.id,
      name: army.name,
      user_id: army.userId,
      province_id: army.provinceId,
      flat_upkeep: army.flatUpkeep,
    }));
    if (armyRows.length) {
      await manager.insert(Army, armyRows as any[]);
    }
    const unitRows = [...state.armies.values()].flatMap((army) =>
      army.units.map((unit) => ({
        id: uuidv4(),
        army_id: army.id,
        troop_type_id: unit.troopType.id,
        count: Math.round(unit.count),
      })),
    );
    if (unitRows.length) {
      await manager.insert(ArmyUnit, unitRows as any[]);
    }
    state.dirtyArmies = false;
  }
}

async function runMatchup(
  manager: EntityManager,
  options: CliOptions,
  westUser: User,
  eastUser: User,
  westClass: ClassKey,
  eastClass: ClassKey,
): Promise<SimulationRunResult> {
  const matchup = `${westClass}_vs_${eastClass}`;
  const runDir = path.join(options.outDir, matchup);
  fs.mkdirSync(runDir, { recursive: true });

  const actionsLogPath = path.join(runDir, 'actions.log');
  const statsLogPath = path.join(runDir, 'turn-stats.csv');
  const resultLogPath = path.join(runDir, 'result.json');
  fs.writeFileSync(actionsLogPath, [
    `matchup=${matchup}`,
    `world=${WORLD_ROWS}x${WORLD_COLS}, provinces=${TOTAL_PROVINCES}, no_water=true, graph_symmetric=true`,
    `login=${WEST_LOGIN}/${SIM_PASSWORD}, ${EAST_LOGIN}/${SIM_PASSWORD}`,
    `minimax=bounded-economic-maximin, candidate_styles=balanced|expansion|economy|military|defense`,
    `balance_threshold=province_gap <= ${(BALANCE_PROVINCE_GAP_THRESHOLD * 100).toFixed(1)}% of world`,
    '',
  ].join('\n'), 'utf-8');
  fs.writeFileSync(statsLogPath, `${statsHeader().map(csvEscape).join(',')}\n`, 'utf-8');

  const state = await resetMatchupState(manager, westUser, eastUser, westClass, eastClass);
  await syncStateToDb(manager, state, true);
  const snapshots: TurnSnapshot[] = [];
  const globalEvents: string[] = [];
  let winner: string | null = null;

  for (let tick = 1; tick <= options.maxTicks; tick++) {
    await waitIfPaused();

    const firstMoverId = tick % 2 === 1 ? westUser.id : eastUser.id;
    const secondMoverId = firstMoverId === westUser.id ? eastUser.id : westUser.id;
    const metrics = emptyMetrics(tick, firstMoverId);
    applyIncomeAndUpkeep(state, metrics);

    const { west, east } = choosePlansByMinimax(state, westUser.id, eastUser.id, firstMoverId);
    const turnActionLines: string[] = [
      '',
      `===== TURN ${tick} | first=${state.users.get(firstMoverId)?.login} | matchup=${matchup} =====`,
      `west_plan=${west.style} worst=${west.worstCaseScore.toFixed(2)} actions=${west.actions.length}`,
      `east_plan=${east.style} worst=${east.worstCaseScore.toFixed(2)} actions=${east.actions.length}`,
    ];

    executeInterleavedPlans(
      state,
      firstMoverId,
      secondMoverId,
      firstMoverId === westUser.id ? west.actions : east.actions,
      firstMoverId === westUser.id ? east.actions : west.actions,
      metrics,
      turnActionLines,
    );
    postProcessTurn(state, metrics);

    for (const battle of metrics.battles) {
      const winnerLogin = state.users.get(battle.winnerId)?.login ?? battle.winnerId;
      const loserLogin = state.users.get(battle.loserId)?.login ?? battle.loserId;
      const event = `turn ${tick}: ${winnerLogin} defeated ${loserLogin} at ${battle.provinceId}; attackerPower=${battle.attackerPower.toFixed(1)} defenderPower=${battle.defenderPower.toFixed(1)}`;
      metrics.events.push(event);
      globalEvents.push(event);
    }
    for (const [userId, techs] of metrics.techsByUser) {
      for (const tech of techs) {
        const event = `turn ${tick}: ${state.users.get(userId)?.login} researched ${tech}`;
        globalEvents.push(event);
      }
    }
    for (const [userId, count] of metrics.capturedByUser) {
      if (count > 0) {
        globalEvents.push(`turn ${tick}: ${state.users.get(userId)?.login} captured ${count} province(s)`);
      }
    }

    fs.appendFileSync(actionsLogPath, `${turnActionLines.join('\n')}\n`, 'utf-8');
    fs.appendFileSync(
      statsLogPath,
      `${turnStatsRow(state, westUser.id, eastUser.id, metrics).map(csvEscape).join(',')}\n`,
      'utf-8',
    );

    snapshots.push(snapshotTurn(state, tick, westUser.id, eastUser.id));
    winner = winnerId(state);

    if (tick % options.dbSyncEvery === 0 || winner || tick === options.maxTicks) {
      await syncStateToDb(manager, state, Boolean(winner));
    }

    if (winner) {
      break;
    }
    if (options.tickDelayMs > 0) {
      await sleep(options.tickDelayMs);
    }
  }

  const balance = assessBalance(state, westUser.id, eastUser.id, winner);
  const result: SimulationRunResult = {
    matchup,
    winnerId: winner,
    winnerLogin: winner ? state.users.get(winner)?.login ?? null : null,
    advantageUserId: balance.balanced ? null : balance.advantageUserId,
    advantageLogin: !balance.balanced && balance.advantageUserId
      ? state.users.get(balance.advantageUserId)?.login ?? null
      : null,
    balanced: balance.balanced,
    ticks: snapshots[snapshots.length - 1]?.tick ?? 0,
    gamechanger: chooseGamechanger(snapshots, globalEvents, winner, balance),
    final: {
      west: summarizeUser(state, westUser.id),
      east: summarizeUser(state, eastUser.id),
      balance: {
        provinceGap: balance.provinceGap,
        provinceGapPercent: balance.provinceGapPercent,
        thresholdPercent: balance.thresholdPercent,
      },
      tickCap: options.maxTicks,
      resourcesSpent: {
        note: 'Per-turn spend/casualty totals are in turn-stats.csv; final stockpiles are included here.',
      },
    },
  };

  fs.writeFileSync(resultLogPath, `${JSON.stringify(result, null, 2)}\n`, 'utf-8');
  return result;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  ensureLocalSimulationTarget(options);
  fs.mkdirSync(options.outDir, { recursive: true });
  writeSimulationControlState(false, 'simulation start', undefined, true);

  await AppDataSource.initialize();
  try {
    let westUser: User;
    let eastUser: User;
    await AppDataSource.manager.transaction(async (manager) => {
      await upsertStaticData(manager);
      await resetSimulationDatabase(manager);
      await createSymmetricWorld(manager);
      [westUser, eastUser] = await ensureSimulationUsers(manager);
    });

    const results: SimulationRunResult[] = [];
    for (const [westClass, eastClass] of matchupPairs(options)) {
      console.log(`Running ${westClass} vs ${eastClass}`);
      const result = await runMatchup(
        AppDataSource.manager,
        options,
        westUser!,
        eastUser!,
        westClass,
        eastClass,
      );
      results.push(result);
      const outcome = result.balanced
        ? 'BALANCED'
        : result.winnerLogin
          ? `winner=${result.winnerLogin}`
          : `advantage=${result.advantageLogin}`;
      console.log(`${result.matchup}: ${outcome} ticks=${result.ticks}`);
    }

    void results;
    console.log(`Class balance simulation logs written to ${options.outDir}`);
  } finally {
    writeSimulationControlState(false, 'simulation finished', undefined, false);
    await AppDataSource.destroy();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

import * as fs from 'fs';
import * as path from 'path';
import { INCOME_RESEARCH_EFFECTS, UPKEEP_RESEARCH_EFFECTS } from '../techs/research-effects';

type ActionType =
  | 'BUILD'
  | 'UPGRADE'
  | 'TRANSFER_TROOPS'
  | 'RESEARCH'
  | 'REMOVE'
  | 'DISBAND'
  | 'ARMY_CREATE'
  | 'ARMY_MOVE'
  | 'ARMY_RECRUIT'
  | 'ARMY_MERGE'
  | 'ARMY_DISBAND'
  | 'ARMY_EDIT'
  | 'COLONIZE';

interface LoginConfig {
  login: string;
  password: string;
}

interface CliOptions {
  apiUrl: string;
  loginPath: string;
  dryRun: boolean;
  ignorePendingCost: boolean;
  maxActions: number | null;
  reserveGold: number;
}

interface AuthUser {
  id: string;
  login: string;
}

interface UserDetails {
  id: string;
  login: string;
  money: number | null;
  projectedIncome: number | null;
  completedResearch?: string[];
}

interface Building {
  id: string;
  type: string;
  name: string;
  cost: number | null;
  income: number | null;
  upkeep: number | null;
  buildable?: boolean;
  upgradeTo?: string | null;
  upgrade_to?: string | null;
  requirementTech?: string[] | null;
  requirement_tech?: string[] | null;
  requirementBuilding?: string | null;
  requirement_building?: string | null;
  uniquePerProvince?: boolean;
  unique_per_province?: boolean;
  allowedProvinceResources?: string[] | null;
  allowed_province_resources?: string[] | null;
  requirementResource?: string | null;
  requirement_resource?: string | null;
  requirementResourceAmount?: number | null;
  requirement_resource_amount?: number | null;
}

interface ProvinceBuilding extends Building {
  instanceId: string;
}

interface ProvinceState {
  id: string;
  userId: string | null;
  buildings?: ProvinceBuilding[];
  buildingCap: number | null;
}

interface ProvinceLayout {
  id: string;
  type: string;
  landscape: string;
  resourceType: string | null;
}

interface ProvinceModel {
  id: string;
  userId: string | null;
  type: string;
  landscape: string;
  resourceType: string | null;
  buildingCap: number;
  buildings: ProvinceBuilding[];
}

interface ActionQueueRow {
  id: string;
  userId: string;
  order?: number;
  actionType: ActionType;
  actionData: Record<string, any>;
}

interface TroopType {
  key: string;
  cost_per_100: number;
}

interface EconomyTotals {
  incomeTotal: number;
  farmGardenIncome: number;
  barracksCount: number;
  capitalCount: number;
  buildingUpkeep: number;
}

interface ResourceBalance {
  produced: Map<string, number>;
  consumed: Map<string, number>;
}

interface ResourceDelta {
  produced: Map<string, number>;
  consumed: Map<string, number>;
}

interface PlannedAction {
  type: 'BUILD' | 'UPGRADE';
  provinceId: string;
  provinceResource: string | null;
  provinceBuildingId?: string;
  buildingId?: string;
  buildingType: string;
  currentBuildingType?: string;
  cost: number;
  netDelta: number;
  baseIncomeDelta: number;
  baseUpkeepDelta: number;
  roi: number;
  scoreNetDelta: number;
  scoreCost: number;
  scoreRoi: number;
  scoreNote?: string;
  resourceDelta: ResourceDelta;
  label: string;
}

interface PendingCostResult {
  total: number;
  warnings: string[];
}

interface PlanResult {
  planned: PlannedAction[];
  startEconomy: EconomyTotals;
  finalEconomy: EconomyTotals;
  startResources: ResourceBalance;
  finalResources: ResourceBalance;
  freeSlotsAtStart: number;
  remainingBudget: number;
}

const DEFAULT_API_URL = 'http://localhost:3000';
const MAX_PENDING_ACTIONS_PER_USER = 200;
const REMOVE_COST = 100;
const COLONIZE_COST = 500;
const UPKEEP_BUILDING_TYPES = new Set(['FORT', 'BARRACKS', 'ARMORY']);
const PIETY_COST_TROOPS = new Set(['paladins']);
const IGNORED_BUILDING_TECH_REQUIREMENTS = new Set([
  'economy.crop_rotation',
]);
const MINE_RESOURCE_INCOME: Record<string, number> = {
  stone: 75,
  iron: 125,
  gold: 300,
};

function printHelpAndExit(): never {
  console.log([
    'Usage: npm run buildout:ideal -- -- [options]',
    '',
    'Reads login.json, logs in, and queues the best income-positive BUILD/UPGRADE actions.',
    'The optimizer considers province resource type, building tech requirements, unique-per-province',
    'rules, global resource production/consumption, current money, projected income, and pending costs.',
    '',
    'Options:',
    '  --login <path>              login.json path. Defaults to api/src/scripts/login.json.',
    '  --api-url <url>             API root. Defaults to API_BASE_URL, VITE_API_BASE_URL, or http://localhost:3000.',
    '  --dry-run                   Print the plan without queueing actions.',
    '  --ignore-pending-cost       Do not subtract already queued money costs from the budget.',
    '  --max-actions <number>      Queue at most this many actions, still capped by the server pending limit.',
    '  --reserve-gold <number>     Keep this much gold unused after pending costs. Defaults to 0.',
    '  --help                      Show this help.',
    '',
    'Examples:',
    '  npm run buildout:ideal -- -- --dry-run',
    '  npm run buildout:ideal -- -- --api-url http://localhost:3000 --dry-run',
    '  npm run buildout:ideal -- -- --api-url http://18.195.206.113/api --dry-run',
  ].join('\n'));
  process.exit(0);
}

function defaultLoginPath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'src/scripts/login.json'),
    path.resolve(__dirname, 'login.json'),
    path.resolve(process.cwd(), 'api/src/scripts/login.json'),
  ];

  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

function normalizeApiUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

function parsePositiveInteger(value: string, label: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return n;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    apiUrl: normalizeApiUrl(
      process.env.API_BASE_URL || process.env.VITE_API_BASE_URL || DEFAULT_API_URL,
    ),
    loginPath: defaultLoginPath(),
    dryRun: false,
    ignorePendingCost: false,
    maxActions: null,
    reserveGold: 0,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];

    if (arg === '--') continue;

    if ((arg === '--login' || arg === '--login-file') && next) {
      options.loginPath = path.resolve(next);
      i++;
      continue;
    }

    if (arg === '--api-url' && next) {
      options.apiUrl = normalizeApiUrl(next);
      i++;
      continue;
    }

    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }

    if (arg === '--ignore-pending-cost') {
      options.ignorePendingCost = true;
      continue;
    }

    if (arg === '--max-actions' && next) {
      options.maxActions = parsePositiveInteger(next, '--max-actions');
      i++;
      continue;
    }

    if ((arg === '--reserve-gold' || arg === '--reserve') && next) {
      const n = Number(next);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error('--reserve-gold must be a non-negative number');
      }
      options.reserveGold = Math.floor(n);
      i++;
      continue;
    }

    if (arg === '--help') printHelpAndExit();

    throw new Error(`Unknown or incomplete argument: ${arg}`);
  }

  return options;
}

function readLoginConfig(loginPath: string): LoginConfig {
  if (!fs.existsSync(loginPath)) {
    throw new Error(`login.json not found: ${loginPath}`);
  }

  const parsed = JSON.parse(fs.readFileSync(loginPath, 'utf-8'));
  if (
    !parsed ||
    typeof parsed.login !== 'string' ||
    parsed.login.trim() === '' ||
    typeof parsed.password !== 'string' ||
    parsed.password.trim() === ''
  ) {
    throw new Error('login.json must contain non-empty "login" and "password" strings');
  }

  return {
    login: parsed.login,
    password: parsed.password,
  };
}

function getCookiePairs(headers: Headers): string[] {
  const anyHeaders = headers as Headers & {
    getSetCookie?: () => string[];
    raw?: () => Record<string, string[]>;
  };

  const setCookieHeaders =
    anyHeaders.getSetCookie?.() ??
    anyHeaders.raw?.()['set-cookie'] ??
    (headers.get('set-cookie') ? [headers.get('set-cookie') as string] : []);

  return setCookieHeaders
    .flatMap((header) => header.split(/,\s*(?=[^;,\s]+=)/))
    .map((cookie) => cookie.split(';')[0]?.trim())
    .filter((cookie): cookie is string => Boolean(cookie));
}

class ApiClient {
  private cookieHeader = '';

  constructor(private readonly apiUrl: string) {}

  async login(credentials: LoginConfig): Promise<AuthUser> {
    const response = await fetch(`${this.apiUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(credentials),
    });

    const body = await this.parseResponse<{ user: AuthUser }>(response);
    const cookiePairs = getCookiePairs(response.headers);
    if (!cookiePairs.length) {
      throw new Error('Login response did not include auth cookies');
    }

    this.cookieHeader = cookiePairs.join('; ');
    return body.user;
  }

  async get<T>(urlPath: string): Promise<T> {
    const response = await fetch(`${this.apiUrl}${urlPath}`, {
      headers: this.authHeaders(),
    });
    return this.parseResponse<T>(response);
  }

  async post<T>(urlPath: string, payload: unknown): Promise<T> {
    const response = await fetch(`${this.apiUrl}${urlPath}`, {
      method: 'POST',
      headers: {
        ...this.authHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    return this.parseResponse<T>(response);
  }

  private authHeaders(): Record<string, string> {
    if (!this.cookieHeader) throw new Error('Not authenticated');
    return { Cookie: this.cookieHeader };
  }

  private async parseResponse<T>(response: Response): Promise<T> {
    const text = await response.text();
    const payload = text ? tryParseJson(text) : null;

    if (!response.ok) {
      const message =
        payload && typeof payload === 'object' && 'message' in payload
          ? JSON.stringify((payload as any).message)
          : text;
      const apiPrefixHint =
        (response.status === 404 || response.status === 405) &&
        !this.apiUrl.endsWith('/api') &&
        text.includes('nginx')
          ? `\nThis looks like the frontend nginx, not the Nest API. Try: --api-url ${this.apiUrl}/api`
          : '';
      throw new Error(`HTTP ${response.status} ${response.statusText}: ${message}${apiPrefixHint}`);
    }

    return payload as T;
  }
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function money(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function parsePositiveNumber(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function fmt(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return 'n/a';
  return Number.isInteger(value) ? String(value) : value.toFixed(digits);
}

function buildingCost(building: Building | undefined, fallback = 0): number {
  if (!building) return fallback;
  const cost = Number(building.cost ?? fallback);
  if (!Number.isFinite(cost) || cost < 0) {
    throw new Error(`Invalid cost for building ${building.type}`);
  }
  return cost;
}

function getUpgradeTo(building: Building): string | null {
  return building.upgradeTo ?? building.upgrade_to ?? null;
}

function getRequirementTech(building: Building): string[] {
  return building.requirementTech ?? building.requirement_tech ?? [];
}

function getRequirementBuilding(building: Building): string | null {
  return building.requirementBuilding ?? building.requirement_building ?? null;
}

function getAllowedProvinceResources(building: Building): string[] {
  return building.allowedProvinceResources ?? building.allowed_province_resources ?? [];
}

function getRequirementResource(building: Building): string | null {
  return building.requirementResource ?? building.requirement_resource ?? null;
}

function getRequirementResourceAmount(building: Building): number {
  return parsePositiveNumber(building.requirementResourceAmount ?? building.requirement_resource_amount ?? 1);
}

function isUniquePerProvince(building: Building): boolean {
  return Boolean(building.uniquePerProvince ?? building.unique_per_province);
}

function hasAllRequiredTech(building: Building, completedResearch: string[]): boolean {
  const completed = new Set(completedResearch);
  return getRequirementTech(building).every((tech) =>
    IGNORED_BUILDING_TECH_REQUIREMENTS.has(tech) || completed.has(tech),
  );
}

function provinceResourceAllows(building: Building, province: ProvinceModel): boolean {
  const allowed = getAllowedProvinceResources(building);
  return allowed.length === 0 || allowed.includes(province.resourceType ?? '');
}

function indexById<T extends { id: string }>(items: T[]): Map<string, T> {
  return new Map(items.map((item) => [item.id, item]));
}

function indexBuildingsByType(buildings: Building[]): Map<string, Building> {
  return new Map(buildings.map((building) => [building.type, building]));
}

function mergeProvinceData(states: ProvinceState[], layouts: ProvinceLayout[]): ProvinceModel[] {
  const layoutById = indexById(layouts);
  return states.map((state) => {
    const layout = layoutById.get(state.id);
    return {
      id: state.id,
      userId: state.userId,
      type: layout?.type ?? 'land',
      landscape: layout?.landscape ?? '',
      resourceType: layout?.resourceType ?? null,
      buildingCap: Math.max(0, Number(state.buildingCap ?? 0)),
      buildings: (state.buildings ?? []).map((building) => ({ ...building })),
    };
  });
}

function cloneProvinces(provinces: ProvinceModel[]): ProvinceModel[] {
  return provinces.map((province) => ({
    ...province,
    buildings: province.buildings.map((building) => ({ ...building })),
  }));
}

function isSyntheticInstanceId(instanceId: string): boolean {
  return instanceId.startsWith('pending-') || instanceId.startsWith('planned-');
}

function findBuildingInstance(
  provinces: ProvinceModel[],
  provinceId: string,
  instanceId: string,
): { province: ProvinceModel; building: ProvinceBuilding; index: number } | null {
  const province = provinces.find((p) => p.id === provinceId);
  if (!province) return null;
  const index = province.buildings.findIndex((b) => b.instanceId === instanceId);
  if (index < 0) return null;
  return { province, building: province.buildings[index], index };
}

function provinceBuildingIndex(provinces: ProvinceModel[]): Map<string, { province: ProvinceModel; building: ProvinceBuilding }> {
  const index = new Map<string, { province: ProvinceModel; building: ProvinceBuilding }>();
  for (const province of provinces) {
    for (const building of province.buildings) {
      index.set(building.instanceId, { province, building });
    }
  }
  return index;
}

function applyPendingActionsToProjection(
  provinces: ProvinceModel[],
  pending: ActionQueueRow[],
  buildingsById: Map<string, Building>,
  buildingsByType: Map<string, Building>,
): ProvinceModel[] {
  const projected = cloneProvinces(provinces);
  const sortedPending = [...pending].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  for (const action of sortedPending) {
    const data = action.actionData ?? {};

    if (action.actionType === 'BUILD') {
      const provinceId = data.province_id ?? data.provinceId;
      const buildingId = data.building_id ?? data.buildingId;
      const province = typeof provinceId === 'string' ? projected.find((p) => p.id === provinceId) : undefined;
      const building = typeof buildingId === 'string' ? buildingsById.get(buildingId) : undefined;
      if (province && building) {
        province.buildings.push({ ...building, instanceId: `pending-build:${action.id}` });
      }
      continue;
    }

    if (action.actionType === 'UPGRADE') {
      const provinceId = data.province_id;
      const provinceBuildingId = data.province_building_id;
      if (typeof provinceId !== 'string' || typeof provinceBuildingId !== 'string') continue;

      const found = findBuildingInstance(projected, provinceId, provinceBuildingId);
      if (!found) continue;

      const upgradeTo = getUpgradeTo(found.building);
      const target = upgradeTo ? buildingsByType.get(upgradeTo) : undefined;
      if (!target) continue;

      found.province.buildings.splice(found.index, 1, {
        ...target,
        instanceId: `pending-upgrade:${action.id}:${provinceBuildingId}`,
      });
      continue;
    }

    if (action.actionType === 'REMOVE') {
      const provinceId = data.province_id;
      const provinceBuildingId = data.province_building_id;
      if (typeof provinceId !== 'string' || typeof provinceBuildingId !== 'string') continue;

      const found = findBuildingInstance(projected, provinceId, provinceBuildingId);
      if (found) found.province.buildings.splice(found.index, 1);
    }
  }

  return projected;
}

function emptyEconomyTotals(): EconomyTotals {
  return {
    incomeTotal: 0,
    farmGardenIncome: 0,
    barracksCount: 0,
    capitalCount: 0,
    buildingUpkeep: 0,
  };
}

function addEconomyTotals(a: EconomyTotals, b: EconomyTotals): EconomyTotals {
  return {
    incomeTotal: a.incomeTotal + b.incomeTotal,
    farmGardenIncome: a.farmGardenIncome + b.farmGardenIncome,
    barracksCount: a.barracksCount + b.barracksCount,
    capitalCount: a.capitalCount + b.capitalCount,
    buildingUpkeep: a.buildingUpkeep + b.buildingUpkeep,
  };
}

function negateEconomyTotals(value: EconomyTotals): EconomyTotals {
  return {
    incomeTotal: -value.incomeTotal,
    farmGardenIncome: -value.farmGardenIncome,
    barracksCount: -value.barracksCount,
    capitalCount: -value.capitalCount,
    buildingUpkeep: -value.buildingUpkeep,
  };
}

function buildingEconomyContribution(building: Building, province: ProvinceModel): EconomyTotals {
  const totals = emptyEconomyTotals();

  switch (building.type) {
    case 'BARRACKS':
      totals.barracksCount += 1;
      break;
    case 'CAPITAL':
      totals.barracksCount += 1;
      totals.capitalCount += 1;
      totals.incomeTotal += parsePositiveNumber(building.income);
      break;
    case 'LIBRARY':
    case 'FORT':
      break;
    case 'FARM':
    case 'GARDEN': {
      const income = parsePositiveNumber(building.income);
      totals.farmGardenIncome += income;
      totals.incomeTotal += income;
      break;
    }
    case 'MINE':
      totals.incomeTotal += MINE_RESOURCE_INCOME[province.resourceType ?? ''] ?? 0;
      break;
    default:
      totals.incomeTotal += parsePositiveNumber(building.income);
  }

  if (UPKEEP_BUILDING_TYPES.has(building.type)) {
    totals.buildingUpkeep += parsePositiveNumber(building.upkeep);
  }

  return totals;
}

function computeEconomyTotals(provinces: ProvinceModel[]): EconomyTotals {
  let totals = emptyEconomyTotals();
  for (const province of provinces) {
    for (const building of province.buildings) {
      totals = addEconomyTotals(totals, buildingEconomyContribution(building, province));
    }
  }
  return totals;
}

function projectedIncome(totals: EconomyTotals, provinceCount: number, completedResearch: string[]): number {
  const ctx = {
    incomeTotal: totals.incomeTotal,
    barracksCount: totals.barracksCount,
    farmGardenIncome: totals.farmGardenIncome,
    provinceCount,
    capitalCount: totals.capitalCount,
  };

  for (const techKey of completedResearch) {
    INCOME_RESEARCH_EFFECTS[techKey]?.(ctx);
  }

  return ctx.incomeTotal;
}

function projectedUpkeep(buildingUpkeep: number, completedResearch: string[]): number {
  const ctx = { totalUpkeep: buildingUpkeep };
  for (const techKey of completedResearch) {
    UPKEEP_RESEARCH_EFFECTS[techKey]?.(ctx);
  }
  return ctx.totalUpkeep;
}

function projectedNetBuildingIncome(
  totals: EconomyTotals,
  provinceCount: number,
  completedResearch: string[],
): number {
  return projectedIncome(totals, provinceCount, completedResearch) -
    projectedUpkeep(totals.buildingUpkeep, completedResearch);
}

function marginalNetDelta(
  currentTotals: EconomyTotals,
  delta: EconomyTotals,
  provinceCount: number,
  completedResearch: string[],
): number {
  const before = projectedNetBuildingIncome(currentTotals, provinceCount, completedResearch);
  const after = projectedNetBuildingIncome(addEconomyTotals(currentTotals, delta), provinceCount, completedResearch);
  return after - before;
}

function emptyResourceBalance(): ResourceBalance {
  return { produced: new Map(), consumed: new Map() };
}

function emptyResourceDelta(): ResourceDelta {
  return { produced: new Map(), consumed: new Map() };
}

function addToMap(map: Map<string, number>, key: string, amount: number): void {
  if (!key || amount === 0) return;
  map.set(key, (map.get(key) ?? 0) + amount);
}

function cloneResourceBalance(balance: ResourceBalance): ResourceBalance {
  return {
    produced: new Map(balance.produced),
    consumed: new Map(balance.consumed),
  };
}

function producedResourceForBuilding(building: Building, province: ProvinceModel): string | null {
  if (building.type === 'MINE' && province.resourceType && province.resourceType in MINE_RESOURCE_INCOME) {
    return province.resourceType;
  }
  if (building.type === 'FORESTRY' && province.resourceType === 'wood') {
    return 'wood';
  }
  return null;
}

function resourceDeltaForBuilding(building: Building, province: ProvinceModel, sign: 1 | -1): ResourceDelta {
  const delta = emptyResourceDelta();

  const produced = producedResourceForBuilding(building, province);
  if (produced) addToMap(delta.produced, produced, sign);

  const required = getRequirementResource(building);
  if (required) addToMap(delta.consumed, required, getRequirementResourceAmount(building) * sign);

  return delta;
}

function addResourceDelta(a: ResourceDelta, b: ResourceDelta): ResourceDelta {
  const result = emptyResourceDelta();
  for (const [key, amount] of a.produced) addToMap(result.produced, key, amount);
  for (const [key, amount] of a.consumed) addToMap(result.consumed, key, amount);
  for (const [key, amount] of b.produced) addToMap(result.produced, key, amount);
  for (const [key, amount] of b.consumed) addToMap(result.consumed, key, amount);
  return result;
}

function computeResourceBalance(provinces: ProvinceModel[]): ResourceBalance {
  const balance = emptyResourceBalance();
  for (const province of provinces) {
    for (const building of province.buildings) {
      const delta = resourceDeltaForBuilding(building, province, 1);
      for (const [key, amount] of delta.produced) addToMap(balance.produced, key, amount);
      for (const [key, amount] of delta.consumed) addToMap(balance.consumed, key, amount);
    }
  }
  return balance;
}

function applyResourceDelta(balance: ResourceBalance, delta: ResourceDelta): ResourceBalance {
  const next = cloneResourceBalance(balance);
  for (const [key, amount] of delta.produced) addToMap(next.produced, key, amount);
  for (const [key, amount] of delta.consumed) addToMap(next.consumed, key, amount);
  return next;
}

function resourceDeltaIsPossible(balance: ResourceBalance, delta: ResourceDelta): boolean {
  const next = applyResourceDelta(balance, delta);
  const resources = new Set([...next.produced.keys(), ...next.consumed.keys()]);
  for (const resource of resources) {
    if ((next.consumed.get(resource) ?? 0) > (next.produced.get(resource) ?? 0)) return false;
  }
  return true;
}

function formatResourceBalance(balance: ResourceBalance): string {
  const resources = [...new Set([...balance.produced.keys(), ...balance.consumed.keys()])].sort();
  if (resources.length === 0) return 'none';

  return resources
    .map((resource) => {
      const produced = balance.produced.get(resource) ?? 0;
      const consumed = balance.consumed.get(resource) ?? 0;
      return `${resource}:${produced - consumed} free (${consumed}/${produced} used)`;
    })
    .join(', ');
}

function pendingIdsByType(pending: ActionQueueRow[]) {
  const upgrades = new Set<string>();
  const removes = new Set<string>();

  for (const action of pending) {
    const data = action.actionData ?? {};
    if (action.actionType === 'UPGRADE' && typeof data.province_building_id === 'string') {
      upgrades.add(data.province_building_id);
    }
    if (action.actionType === 'REMOVE' && typeof data.province_building_id === 'string') {
      removes.add(data.province_building_id);
    }
  }

  return { upgrades, removes };
}

function estimateRecruitmentCost(
  action: ActionQueueRow,
  troopByKey: Map<string, TroopType>,
  warnings: string[],
): number {
  const units = action.actionData?.units;
  if (!Array.isArray(units)) return 0;

  let total = 0;
  for (const unit of units) {
    const troopKey = unit?.troop_type_key;
    const count = Number(unit?.count ?? 0);
    if (typeof troopKey !== 'string' || !Number.isFinite(count) || count <= 0) {
      warnings.push(`Could not estimate malformed recruitment payload for action ${action.id}`);
      continue;
    }
    if (PIETY_COST_TROOPS.has(troopKey)) continue;

    const troopType = troopByKey.get(troopKey);
    if (!troopType) {
      warnings.push(`Could not estimate recruitment cost for unknown troop type "${troopKey}" in action ${action.id}`);
      continue;
    }

    total += Math.ceil((count / 100) * money(troopType.cost_per_100));
  }

  return total;
}

function estimatePendingMoneyCost(
  pending: ActionQueueRow[],
  buildingsById: Map<string, Building>,
  buildingsByType: Map<string, Building>,
  provinceBuildingByInstanceId: Map<string, { province: ProvinceModel; building: ProvinceBuilding }>,
  troopByKey: Map<string, TroopType>,
): PendingCostResult {
  const warnings: string[] = [];
  let total = 0;

  for (const action of pending) {
    const data = action.actionData ?? {};
    switch (action.actionType) {
      case 'BUILD': {
        const buildingId = data.building_id ?? data.buildingId;
        const building = typeof buildingId === 'string' ? buildingsById.get(buildingId) : undefined;
        if (!building) {
          warnings.push(`Could not estimate BUILD cost for pending action ${action.id}`);
          break;
        }
        total += buildingCost(building);
        break;
      }
      case 'UPGRADE': {
        const provinceBuildingId = data.province_building_id;
        const current = typeof provinceBuildingId === 'string'
          ? provinceBuildingByInstanceId.get(provinceBuildingId)?.building
          : undefined;
        const upgradeTo = current ? getUpgradeTo(current) : null;
        const upgradeBuilding = upgradeTo ? buildingsByType.get(upgradeTo) : undefined;
        if (!upgradeBuilding) {
          warnings.push(`Could not estimate UPGRADE cost for pending action ${action.id}`);
          break;
        }
        total += buildingCost(upgradeBuilding);
        break;
      }
      case 'REMOVE':
        total += REMOVE_COST;
        break;
      case 'COLONIZE':
        total += COLONIZE_COST;
        break;
      case 'ARMY_CREATE':
      case 'ARMY_RECRUIT':
        total += estimateRecruitmentCost(action, troopByKey, warnings);
        break;
      default:
        break;
    }
  }

  return { total, warnings };
}

function buildEconomyDelta(province: ProvinceModel, target: Building, current?: Building): EconomyTotals {
  const targetContribution = buildingEconomyContribution(target, province);
  const currentContribution = current
    ? negateEconomyTotals(buildingEconomyContribution(current, province))
    : emptyEconomyTotals();
  return addEconomyTotals(targetContribution, currentContribution);
}

function buildResourceDelta(province: ProvinceModel, target: Building, current?: Building): ResourceDelta {
  const targetDelta = resourceDeltaForBuilding(target, province, 1);
  const currentDelta = current
    ? resourceDeltaForBuilding(current, province, -1)
    : emptyResourceDelta();
  return addResourceDelta(targetDelta, currentDelta);
}

function canDirectBuild(building: Building, province: ProvinceModel, completedResearch: string[]): boolean {
  if (building.buildable === false) return false;
  if (getRequirementBuilding(building)) return false;
  if (!hasAllRequiredTech(building, completedResearch)) return false;
  if (!provinceResourceAllows(building, province)) return false;
  if (isUniquePerProvince(building) && province.buildings.some((b) => b.type === building.type)) return false;
  return true;
}

function canUpgradeTo(
  current: ProvinceBuilding,
  target: Building,
  province: ProvinceModel,
  completedResearch: string[],
): boolean {
  if (isSyntheticInstanceId(current.instanceId)) return false;
  if (!hasAllRequiredTech(target, completedResearch)) return false;
  if (!provinceResourceAllows(target, province)) return false;

  const requiredPrevious = getRequirementBuilding(target);
  if (requiredPrevious && requiredPrevious !== current.type) return false;

  if (
    isUniquePerProvince(target) &&
    province.buildings.some((building) => building.instanceId !== current.instanceId && building.type === target.type)
  ) {
    return false;
  }

  return true;
}

function getBuildScoreTarget(
  building: Building,
  province: ProvinceModel,
  buildingsByType: Map<string, Building>,
  completedResearch: string[],
): Building | undefined {
  const upgradeTo = getUpgradeTo(building);
  const target = upgradeTo ? buildingsByType.get(upgradeTo) : undefined;
  if (!target) return undefined;
  if (getRequirementBuilding(target) !== building.type) return undefined;
  if (!hasAllRequiredTech(target, completedResearch)) return undefined;
  if (!provinceResourceAllows(target, province)) return undefined;
  if (isUniquePerProvince(target) && province.buildings.some((b) => b.type === target.type)) return undefined;
  return target;
}

function makeCandidate(params: {
  type: 'BUILD' | 'UPGRADE';
  province: ProvinceModel;
  target: Building;
  current?: ProvinceBuilding;
  finalTarget?: Building;
  currentEconomy: EconomyTotals;
  currentResources: ResourceBalance;
  provinceCount: number;
  completedResearch: string[];
  budget: number;
}): PlannedAction | null {
  const cost = buildingCost(params.target);
  if (cost > params.budget) return null;

  const economyDelta = buildEconomyDelta(params.province, params.target, params.current);
  const resourceDelta = buildResourceDelta(params.province, params.target, params.current);
  if (!resourceDeltaIsPossible(params.currentResources, resourceDelta)) return null;

  const netDelta = marginalNetDelta(
    params.currentEconomy,
    economyDelta,
    params.provinceCount,
    params.completedResearch,
  );
  if (netDelta <= 0) return null;

  const roi = cost > 0 ? netDelta / cost : Number.POSITIVE_INFINITY;
  const finalTarget = params.finalTarget ?? params.target;
  const scoreEconomyDelta = buildEconomyDelta(params.province, finalTarget, params.current);
  const scoreNetDelta = marginalNetDelta(
    params.currentEconomy,
    scoreEconomyDelta,
    params.provinceCount,
    params.completedResearch,
  );
  const scoreCost = params.finalTarget && params.finalTarget.type !== params.target.type
    ? cost + buildingCost(params.finalTarget)
    : cost;
  const scoreRoi = scoreCost > 0 ? scoreNetDelta / scoreCost : Number.POSITIVE_INFINITY;
  const scoreNote = params.finalTarget && params.finalTarget.type !== params.target.type
    ? `eventual ${params.finalTarget.type} score +${fmt(scoreNetDelta)}/turn for ${scoreCost}g`
    : undefined;
  const baseIncomeDelta = economyDelta.incomeTotal;
  const baseUpkeepDelta = economyDelta.buildingUpkeep;
  const provinceSuffix = params.province.resourceType ? ` (${params.province.resourceType})` : '';

  if (params.type === 'BUILD') {
    return {
      type: 'BUILD',
      provinceId: params.province.id,
      provinceResource: params.province.resourceType,
      buildingId: params.target.id,
      buildingType: params.target.type,
      cost,
      netDelta,
      baseIncomeDelta,
      baseUpkeepDelta,
      roi,
      scoreNetDelta,
      scoreCost,
      scoreRoi,
      scoreNote,
      resourceDelta,
      label: `${params.target.type} in province ${params.province.id}${provinceSuffix}`,
    };
  }

  if (!params.current) return null;

  return {
    type: 'UPGRADE',
    provinceId: params.province.id,
    provinceResource: params.province.resourceType,
    provinceBuildingId: params.current.instanceId,
    buildingType: params.target.type,
    currentBuildingType: params.current.type,
    cost,
    netDelta,
    baseIncomeDelta,
    baseUpkeepDelta,
    roi,
    scoreNetDelta,
    scoreCost,
    scoreRoi,
    scoreNote,
    resourceDelta,
    label: `${params.current.type} ${params.current.instanceId} in province ${params.province.id}${provinceSuffix} -> ${params.target.type}`,
  };
}

function compareCandidates(a: PlannedAction, b: PlannedAction): number {
  const scoreNetDelta = b.scoreNetDelta - a.scoreNetDelta;
  if (scoreNetDelta !== 0) return scoreNetDelta;

  const scoreRoiDelta = b.scoreRoi - a.scoreRoi;
  if (scoreRoiDelta !== 0) return scoreRoiDelta;

  const immediateNetDelta = b.netDelta - a.netDelta;
  if (immediateNetDelta !== 0) return immediateNetDelta;

  const roiDelta = b.roi - a.roi;
  if (roiDelta !== 0) return roiDelta;

  const costDelta = a.cost - b.cost;
  if (costDelta !== 0) return costDelta;

  return a.label.localeCompare(b.label);
}

function findCandidates(params: {
  provinces: ProvinceModel[];
  buildings: Building[];
  buildingsByType: Map<string, Building>;
  currentEconomy: EconomyTotals;
  currentResources: ResourceBalance;
  completedResearch: string[];
  budget: number;
}): PlannedAction[] {
  const provinceCount = params.provinces.length;
  const candidates: PlannedAction[] = [];

  for (const province of params.provinces) {
    if (province.type === 'water') continue;

    const freeSlots = Math.max(0, province.buildingCap - province.buildings.length);
    if (freeSlots > 0) {
      for (const building of params.buildings) {
        if (!canDirectBuild(building, province, params.completedResearch)) continue;

        const candidate = makeCandidate({
          type: 'BUILD',
          province,
          target: building,
          finalTarget: getBuildScoreTarget(building, province, params.buildingsByType, params.completedResearch),
          currentEconomy: params.currentEconomy,
          currentResources: params.currentResources,
          provinceCount,
          completedResearch: params.completedResearch,
          budget: params.budget,
        });
        if (candidate) candidates.push(candidate);
      }
    }

    for (const current of province.buildings) {
      const upgradeTo = getUpgradeTo(current);
      const target = upgradeTo ? params.buildingsByType.get(upgradeTo) : undefined;
      if (!target || !canUpgradeTo(current, target, province, params.completedResearch)) continue;

      const candidate = makeCandidate({
        type: 'UPGRADE',
        province,
        target,
        current,
        currentEconomy: params.currentEconomy,
        currentResources: params.currentResources,
        provinceCount,
        completedResearch: params.completedResearch,
        budget: params.budget,
      });
      if (candidate) candidates.push(candidate);
    }
  }

  return candidates.sort(compareCandidates);
}

function applyPlannedAction(
  action: PlannedAction,
  provinces: ProvinceModel[],
  buildingsById: Map<string, Building>,
  buildingsByType: Map<string, Building>,
): EconomyTotals {
  const province = provinces.find((p) => p.id === action.provinceId);
  if (!province) throw new Error(`Internal planner error: province ${action.provinceId} disappeared`);

  if (action.type === 'BUILD') {
    const building = action.buildingId ? buildingsById.get(action.buildingId) : undefined;
    if (!building) throw new Error(`Internal planner error: building ${action.buildingId} disappeared`);

    province.buildings.push({
      ...building,
      instanceId: `planned-build:${action.buildingId}:${province.buildings.length + 1}`,
    });
    return buildEconomyDelta(province, building);
  }

  const instanceId = action.provinceBuildingId;
  if (!instanceId) throw new Error('Internal planner error: upgrade action has no provinceBuildingId');

  const found = findBuildingInstance(provinces, action.provinceId, instanceId);
  if (!found) throw new Error(`Internal planner error: building ${instanceId} disappeared`);

  const target = buildingsByType.get(action.buildingType);
  if (!target) throw new Error(`Internal planner error: target ${action.buildingType} disappeared`);

  found.province.buildings.splice(found.index, 1, {
    ...target,
    instanceId: `planned-upgrade:${instanceId}`,
  });
  return buildEconomyDelta(found.province, target, found.building);
}

function countFreeSlots(provinces: ProvinceModel[]): number {
  return provinces.reduce(
    (sum, province) => sum + Math.max(0, province.buildingCap - province.buildings.length),
    0,
  );
}

function buildPlan(params: {
  provincesAfterPending: ProvinceModel[];
  buildings: Building[];
  buildingsById: Map<string, Building>;
  buildingsByType: Map<string, Building>;
  completedResearch: string[];
  budget: number;
  actionLimit: number;
}): PlanResult {
  const provinces = cloneProvinces(params.provincesAfterPending);
  let currentEconomy = computeEconomyTotals(provinces);
  let currentResources = computeResourceBalance(provinces);
  let budget = params.budget;
  const planned: PlannedAction[] = [];
  const freeSlotsAtStart = countFreeSlots(provinces);

  while (planned.length < params.actionLimit) {
    const candidates = findCandidates({
      provinces,
      buildings: params.buildings,
      buildingsByType: params.buildingsByType,
      currentEconomy,
      currentResources,
      completedResearch: params.completedResearch,
      budget,
    });

    const best = candidates[0];
    if (!best) break;

    const appliedDelta = applyPlannedAction(best, provinces, params.buildingsById, params.buildingsByType);
    currentEconomy = addEconomyTotals(currentEconomy, appliedDelta);
    currentResources = applyResourceDelta(currentResources, best.resourceDelta);
    budget -= best.cost;
    planned.push(best);
  }

  return {
    planned,
    startEconomy: computeEconomyTotals(params.provincesAfterPending),
    finalEconomy: currentEconomy,
    startResources: computeResourceBalance(params.provincesAfterPending),
    finalResources: currentResources,
    freeSlotsAtStart,
    remainingBudget: budget,
  };
}

function assertOwnedProvince(province: ProvinceModel | undefined, userId: string, context: string): ProvinceModel {
  if (!province) throw new Error(`${context}: province not found`);

  if (province.userId !== userId) {
    throw new Error(
      `${context}: province ${province.id} is not owned by authenticated user ${userId} (owner: ${province.userId ?? 'none'})`,
    );
  }

  return province;
}

function validatePlan(
  plan: PlannedAction[],
  userId: string,
  provinces: ProvinceModel[],
  pending: ActionQueueRow[],
  buildingsById: Map<string, Building>,
  buildingsByType: Map<string, Building>,
  completedResearch: string[],
): void {
  const pendingIds = pendingIdsByType(pending);
  const projected = applyPendingActionsToProjection(
    provinces.filter((province) => province.userId === userId),
    pending,
    buildingsById,
    buildingsByType,
  );
  let resources = computeResourceBalance(projected);

  for (const action of plan) {
    const province = assertOwnedProvince(
      projected.find((p) => p.id === action.provinceId),
      userId,
      `Final validation for ${action.type}`,
    );

    if (action.type === 'BUILD') {
      if (province.buildings.length >= province.buildingCap) {
        throw new Error(`Final validation: province ${province.id} has no free building slot`);
      }

      const building = action.buildingId ? buildingsById.get(action.buildingId) : undefined;
      if (!building) throw new Error(`Final validation: building ${action.buildingId} not found`);
      if (!canDirectBuild(building, province, completedResearch)) {
        throw new Error(`Final validation: ${building.type} can no longer be built in province ${province.id}`);
      }
      if (!resourceDeltaIsPossible(resources, action.resourceDelta)) {
        throw new Error(`Final validation: resource constraints no longer allow ${action.label}`);
      }

      province.buildings.push({ ...building, instanceId: `planned-validation-build:${action.buildingId}` });
      resources = applyResourceDelta(resources, action.resourceDelta);
      continue;
    }

    const provinceBuildingId = action.provinceBuildingId;
    if (!provinceBuildingId) throw new Error('Final validation: upgrade action has no provinceBuildingId');
    if (pendingIds.upgrades.has(provinceBuildingId) || pendingIds.removes.has(provinceBuildingId)) {
      throw new Error(`Final validation: building ${provinceBuildingId} already has a pending action`);
    }

    const found = findBuildingInstance(projected, action.provinceId, provinceBuildingId);
    if (!found) throw new Error(`Final validation: building ${provinceBuildingId} is not in province ${province.id}`);
    if (found.building.type !== action.currentBuildingType) {
      throw new Error(
        `Final validation: building ${provinceBuildingId} is now ${found.building.type}, expected ${action.currentBuildingType}`,
      );
    }

    const target = buildingsByType.get(action.buildingType);
    if (!target) throw new Error(`Final validation: upgrade target ${action.buildingType} not found`);
    if (!canUpgradeTo(found.building, target, province, completedResearch)) {
      throw new Error(`Final validation: ${action.label} can no longer be upgraded`);
    }
    if (!resourceDeltaIsPossible(resources, action.resourceDelta)) {
      throw new Error(`Final validation: resource constraints no longer allow ${action.label}`);
    }

    found.province.buildings.splice(found.index, 1, {
      ...target,
      instanceId: `planned-validation-upgrade:${provinceBuildingId}`,
    });
    resources = applyResourceDelta(resources, action.resourceDelta);
  }
}

async function queuePlannedAction(client: ApiClient, action: PlannedAction, userId: string): Promise<ActionQueueRow> {
  const payload = action.type === 'UPGRADE'
    ? {
      type: 'UPGRADE',
      actionData: {
        province_id: action.provinceId,
        province_building_id: action.provinceBuildingId,
      },
    }
    : {
      type: 'BUILD',
      actionData: {
        province_id: action.provinceId,
        building_id: action.buildingId,
      },
    };

  const queued = await client.post<ActionQueueRow>('/actions', payload);
  if (queued.userId !== userId) {
    throw new Error(`Server queued action ${queued.id} for unexpected user ${queued.userId}`);
  }
  if (queued.actionType !== action.type) {
    throw new Error(`Server queued unexpected action type ${queued.actionType} for action ${queued.id}`);
  }
  return queued;
}

function sumCost(actions: PlannedAction[], type?: PlannedAction['type']): number {
  return actions
    .filter((action) => !type || action.type === type)
    .reduce((sum, action) => sum + action.cost, 0);
}

function sumNetDelta(actions: PlannedAction[]): number {
  return actions.reduce((sum, action) => sum + action.netDelta, 0);
}

function describeAction(action: PlannedAction): string {
  const roi = Number.isFinite(action.roi) ? fmt(action.roi, 3) : 'inf';
  const baseParts = [`+${fmt(action.netDelta)}/turn`, `${action.cost}g`, `roi=${roi}`];
  if (action.scoreNote) baseParts.push(action.scoreNote);
  if (action.baseIncomeDelta !== action.netDelta || action.baseUpkeepDelta !== 0) {
    baseParts.push(`baseIncomeDelta=${action.baseIncomeDelta}`);
    if (action.baseUpkeepDelta !== 0) baseParts.push(`baseUpkeepDelta=${action.baseUpkeepDelta}`);
  }
  return `${action.type}: ${action.label} (${baseParts.join(', ')})`;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const credentials = readLoginConfig(options.loginPath);
  const client = new ApiClient(options.apiUrl);

  const loggedInUser = await client.login(credentials);
  if (loggedInUser.login !== credentials.login) {
    throw new Error(
      `Authenticated login mismatch: login.json has "${credentials.login}", API returned "${loggedInUser.login}"`,
    );
  }

  const [me, user, states, layouts, buildings, pending, troopTypes] = await Promise.all([
    client.get<AuthUser>('/auth/me'),
    client.get<UserDetails>(`/users/${loggedInUser.id}`),
    client.get<ProvinceState[]>('/provinces/state'),
    client.get<ProvinceLayout[]>('/provinces/layout'),
    client.get<Building[]>('/buildings'),
    client.get<ActionQueueRow[]>('/actions/pending'),
    client.get<TroopType[]>('/armies/troop-types'),
  ]);

  if (me.id !== loggedInUser.id || user.id !== loggedInUser.id) {
    throw new Error('Authenticated user id changed between login and data fetch');
  }

  const provinces = mergeProvinceData(states, layouts);
  const ownedProvinces = provinces
    .filter((province) => province.userId === loggedInUser.id)
    .sort((a, b) => a.id.localeCompare(b.id));
  const buildingsById = indexById(buildings);
  const buildingsByType = indexBuildingsByType(buildings);
  const provinceBuildingById = provinceBuildingIndex(ownedProvinces);
  const troopByKey = new Map(troopTypes.map((troopType) => [troopType.key, troopType]));

  const pendingCost = options.ignorePendingCost
    ? { total: 0, warnings: [] }
    : estimatePendingMoneyCost(pending, buildingsById, buildingsByType, provinceBuildingById, troopByKey);

  const completedResearch = user.completedResearch ?? [];
  const currentMoney = money(user.money);
  const projectedIncomeValue = money(user.projectedIncome);
  const totalFutureMoney = Math.max(0, currentMoney + projectedIncomeValue);
  const budget = Math.max(0, totalFutureMoney - pendingCost.total - options.reserveGold);
  const remainingQueueSlots = Math.max(0, MAX_PENDING_ACTIONS_PER_USER - pending.length);
  const actionLimit = Math.max(0, Math.min(
    remainingQueueSlots,
    options.maxActions ?? remainingQueueSlots,
  ));

  const provincesAfterPending = applyPendingActionsToProjection(
    ownedProvinces,
    pending,
    buildingsById,
    buildingsByType,
  );
  const currentEconomy = computeEconomyTotals(ownedProvinces);
  const pendingEconomy = computeEconomyTotals(provincesAfterPending);
  const provinceCount = ownedProvinces.length;
  const pendingNetDelta =
    projectedNetBuildingIncome(pendingEconomy, provinceCount, completedResearch) -
    projectedNetBuildingIncome(currentEconomy, provinceCount, completedResearch);

  const planResult = buildPlan({
    provincesAfterPending,
    buildings,
    buildingsById,
    buildingsByType,
    completedResearch,
    budget,
    actionLimit,
  });

  const plannedUpgradeCount = planResult.planned.filter((action) => action.type === 'UPGRADE').length;
  const plannedBuildCount = planResult.planned.filter((action) => action.type === 'BUILD').length;
  const plannedCost = sumCost(planResult.planned);
  const plannedNetDelta = sumNetDelta(planResult.planned);
  const totalQueuedNetDelta = pendingNetDelta + plannedNetDelta;
  const queuedForecastLabel = options.dryRun
    ? 'pending buildout if executed'
    : 'pending buildout after this run';

  console.log(`Authenticated as ${loggedInUser.login} (${loggedInUser.id})`);
  console.log(`API: ${options.apiUrl}`);
  console.log(`login.json: ${options.loginPath}`);
  console.log(`Money: current=${currentMoney}, projectedIncome=${projectedIncomeValue}, existingPendingCost=${pendingCost.total}, reserve=${options.reserveGold}, usableBudget=${budget}`);
  console.log(`Owned provinces=${ownedProvinces.length}, free slots after pending=${planResult.freeSlotsAtStart}, pending actions=${pending.length}/${MAX_PENDING_ACTIONS_PER_USER}, actionLimit=${actionLimit}`);
  console.log(`Resources after pending: ${formatResourceBalance(planResult.startResources)}`);
  console.log(`Resources after plan: ${formatResourceBalance(planResult.finalResources)}`);
  console.log(`Plan: upgrades=${plannedUpgradeCount} (${sumCost(planResult.planned, 'UPGRADE')}g), builds=${plannedBuildCount} (${sumCost(planResult.planned, 'BUILD')}g), total=${plannedCost}g, remaining=${planResult.remainingBudget}g`);
  console.log(`Income forecast: this run +${fmt(plannedNetDelta)}/turn; ${queuedForecastLabel} +${fmt(totalQueuedNetDelta)}/turn, projectedIncome ${projectedIncomeValue} -> ${fmt(projectedIncomeValue + totalQueuedNetDelta)}`);

  if (remainingQueueSlots === 0) console.log('Queue is full; no actions can be queued.');
  for (const warning of pendingCost.warnings) console.log(`Warning: ${warning}`);

  if (planResult.planned.length === 0) {
    console.log('Nothing to queue.');
    return;
  }

  if (options.dryRun) {
    console.log('Dry run: no actions queued.');
    for (const action of planResult.planned) {
      console.log(`  ${describeAction(action)}`);
    }
    return;
  }

  const [freshStates, freshLayouts, freshPending] = await Promise.all([
    client.get<ProvinceState[]>('/provinces/state'),
    client.get<ProvinceLayout[]>('/provinces/layout'),
    client.get<ActionQueueRow[]>('/actions/pending'),
  ]);
  const freshProvinces = mergeProvinceData(freshStates, freshLayouts);
  validatePlan(
    planResult.planned,
    loggedInUser.id,
    freshProvinces,
    freshPending,
    buildingsById,
    buildingsByType,
    completedResearch,
  );

  let queuedCount = 0;
  for (const action of planResult.planned) {
    const queued = await queuePlannedAction(client, action, loggedInUser.id);
    queuedCount++;
    console.log(`Queued ${queued.actionType} ${queued.id}: ${describeAction(action)}`);
  }

  console.log(`Done. Queued ${queuedCount} action(s).`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

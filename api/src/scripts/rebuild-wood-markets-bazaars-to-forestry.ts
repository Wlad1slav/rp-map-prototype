import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { INCOME_RESEARCH_EFFECTS } from '../techs/research-effects';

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

type PlanKind = 'BUILD_EMPTY_SLOT' | 'REBUILD_TRADE';

interface CliOptions {
  apiUrl: string;
  loginPath: string;
  dryRun: boolean;
  yes: boolean;
  ignoreBudget: boolean;
  ignoreForestingTech: boolean;
  ignorePendingCost: boolean;
  maxTargets: number | null;
  reserveGold: number;
  showAll: boolean;
}

interface LoginConfig {
  login: string;
  password: string;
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
  destructible?: boolean;
  upgradeTo?: string | null;
  upgrade_to?: string | null;
  requirementBuilding?: string | null;
  requirement_building?: string | null;
  requirementTech?: string[] | null;
  requirement_tech?: string[] | null;
  allowedProvinceResources?: string[] | null;
  allowed_province_resources?: string[] | null;
  uniquePerProvince?: boolean;
  unique_per_province?: boolean;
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
  regionId: string;
}

interface ProvinceModel {
  id: string;
  userId: string | null;
  type: string;
  landscape: string;
  resourceType: string | null;
  regionId: string;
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
}

interface PlannedForestry {
  kind: PlanKind;
  provinceId: string;
  regionId: string;
  landscape: string;
  resourceType: string | null;
  buildingCap: number;
  buildingCountBefore: number;
  sourceBuildingInstanceId?: string;
  sourceBuildingType?: string;
  sourceIncome: number;
  forestryIncome: number;
  cost: number;
  actionCount: number;
}

interface PendingCostResult {
  total: number;
  warnings: string[];
}

const DEFAULT_API_URL = 'http://localhost:3000';
const MAX_PENDING_ACTIONS_PER_USER = 200;
const REMOVE_COST = 100;
const COLONIZE_COST = 500;
const FORESTRY_TYPE = 'FORESTRY';
const MARKET_TYPE = 'MARKET';
const BAZAAR_TYPE = 'BAZAAR';
const FORESTING_TECH = 'economy.foresting';
const TARGET_RESOURCE = 'wood';
const TRADE_REBUILD_TYPES = new Set([BAZAAR_TYPE, MARKET_TYPE]);
const PIETY_COST_TROOPS = new Set(['paladins']);
const MINE_INCOME_BY_RESOURCE: Record<string, number> = {
  stone: 75,
  iron: 125,
  gold: 300,
};

function printHelpAndExit(): never {
  console.log([
    'Usage: npm run rebuild:wood-forestry -- -- [script-options]',
    '',
    'Reads login.json, logs in, finds owned wood provinces without FORESTRY,',
    'and queues either BUILD FORESTRY in a free slot or REMOVE BAZAAR/MARKET',
    'followed by BUILD FORESTRY when the province is full.',
    '',
    'By default the script prints the full forecast and asks for confirmation before queueing.',
    '',
    'Options:',
    '  --login <path>              login.json path. Defaults to api/src/scripts/login.json.',
    '  --api-url <url>             API root. Defaults to API_BASE_URL, VITE_API_BASE_URL, or http://localhost:3000.',
    '  --dry-run                   Print the plan without queueing actions or asking for confirmation.',
    '  --yes, -y                   Skip the confirmation prompt.',
    '  --max-targets <number>      Build/rebuild FORESTRY in at most this many provinces.',
    '  --reserve-gold <number>     Keep this much gold unused after pending costs. Defaults to 0.',
    '  --ignore-pending-cost       Do not subtract already queued money costs from the budget.',
    '  --ignore-budget             Do not abort when estimated money is insufficient.',
    '  --ignore-foresting-tech     Allow queueing FORESTRY without completed economy.foresting.',
    '  --show-all                  Print every province row in long plans.',
    '  --help                      Show this help.',
    '',
    'Examples:',
    '  npm run rebuild:wood-forestry -- -- --dry-run',
    '  npm run rebuild:wood-forestry -- -- --api-url http://localhost:3000',
    '  npm run rebuild:wood-forestry -- -- --api-url http://18.195.206.113/api --dry-run',
  ].join('\n'));
  process.exit(0);
}

function normalizeApiUrl(value: string): string {
  return value.replace(/\/+$/, '');
}

function defaultLoginPath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'src/scripts/login.json'),
    path.resolve(__dirname, 'login.json'),
    path.resolve(process.cwd(), 'api/src/scripts/login.json'),
  ];

  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[0];
}

function parsePositiveInteger(value: string, label: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${label} must be a positive integer`);
  }
  return n;
}

function parseNonNegativeInteger(value: string, label: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${label} must be a non-negative number`);
  }
  return Math.floor(n);
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    apiUrl: normalizeApiUrl(
      process.env.API_BASE_URL || process.env.VITE_API_BASE_URL || DEFAULT_API_URL,
    ),
    loginPath: defaultLoginPath(),
    dryRun: false,
    yes: false,
    ignoreBudget: false,
    ignoreForestingTech: false,
    ignorePendingCost: false,
    maxTargets: null,
    reserveGold: 0,
    showAll: false,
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

    if (arg === '--yes' || arg === '-y') {
      options.yes = true;
      continue;
    }

    if (arg === '--ignore-budget') {
      options.ignoreBudget = true;
      continue;
    }

    if (arg === '--ignore-foresting-tech') {
      options.ignoreForestingTech = true;
      continue;
    }

    if (arg === '--ignore-pending-cost') {
      options.ignorePendingCost = true;
      continue;
    }

    if ((arg === '--max-targets' || arg === '--limit') && next) {
      options.maxTargets = parsePositiveInteger(next, '--max-targets');
      i++;
      continue;
    }

    if ((arg === '--reserve-gold' || arg === '--reserve') && next) {
      options.reserveGold = parseNonNegativeInteger(next, '--reserve-gold');
      i++;
      continue;
    }

    if (arg === '--show-all') {
      options.showAll = true;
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

  async delete<T>(urlPath: string): Promise<T> {
    const response = await fetch(`${this.apiUrl}${urlPath}`, {
      method: 'DELETE',
      headers: this.authHeaders(),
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

function fmtSigned(value: number, digits = 2): string {
  if (!Number.isFinite(value)) return 'n/a';
  return `${value >= 0 ? '+' : ''}${fmt(value, digits)}`;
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

function getRequirementBuilding(building: Building): string | null {
  return building.requirementBuilding ?? building.requirement_building ?? null;
}

function getRequirementTech(building: Building): string[] {
  return building.requirementTech ?? building.requirement_tech ?? [];
}

function getAllowedProvinceResources(building: Building): string[] {
  return building.allowedProvinceResources ?? building.allowed_province_resources ?? [];
}

function isUniquePerProvince(building: Building): boolean {
  return Boolean(building.uniquePerProvince ?? building.unique_per_province);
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
      regionId: layout?.regionId ?? '',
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

  const index = province.buildings.findIndex((building) => building.instanceId === instanceId);
  if (index < 0) return null;

  return { province, building: province.buildings[index], index };
}

function provinceBuildingIndex(
  provinces: ProvinceModel[],
): Map<string, { province: ProvinceModel; building: ProvinceBuilding }> {
  const index = new Map<string, { province: ProvinceModel; building: ProvinceBuilding }>();
  for (const province of provinces) {
    for (const building of province.buildings) {
      index.set(building.instanceId, { province, building });
    }
  }
  return index;
}

function hasBuildingType(province: ProvinceModel, type: string): boolean {
  return province.buildings.some((building) => building.type === type);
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
  };
}

function addEconomyTotals(a: EconomyTotals, b: EconomyTotals): EconomyTotals {
  return {
    incomeTotal: a.incomeTotal + b.incomeTotal,
    farmGardenIncome: a.farmGardenIncome + b.farmGardenIncome,
    barracksCount: a.barracksCount + b.barracksCount,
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
      totals.incomeTotal += MINE_INCOME_BY_RESOURCE[province.resourceType ?? ''] ?? 0;
      break;
    default:
      totals.incomeTotal += parsePositiveNumber(building.income);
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

function projectedBuildingIncome(provinces: ProvinceModel[], completedResearch: string[]): number {
  const totals = computeEconomyTotals(provinces);
  const ctx = {
    incomeTotal: totals.incomeTotal,
    barracksCount: totals.barracksCount,
    farmGardenIncome: totals.farmGardenIncome,
    provinceCount: provinces.length,
    capitalCount: 1,
  };

  for (const techKey of completedResearch) {
    INCOME_RESEARCH_EFFECTS[techKey]?.(ctx);
  }

  return ctx.incomeTotal;
}

function applyPlannedForestry(
  provincesAfterPending: ProvinceModel[],
  plan: PlannedForestry[],
  forestry: Building,
): ProvinceModel[] {
  const projected = cloneProvinces(provincesAfterPending);

  for (const item of plan) {
    const province = projected.find((p) => p.id === item.provinceId);
    if (!province) throw new Error(`Internal planner error: province ${item.provinceId} disappeared`);
    if (hasBuildingType(province, FORESTRY_TYPE)) {
      throw new Error(`Internal planner error: province ${item.provinceId} already has FORESTRY`);
    }

    if (item.kind === 'REBUILD_TRADE') {
      const sourceId = item.sourceBuildingInstanceId;
      if (!sourceId) throw new Error('Internal planner error: rebuild action has no source building');
      const found = findBuildingInstance(projected, item.provinceId, sourceId);
      if (!found) throw new Error(`Internal planner error: source building ${sourceId} disappeared`);
      if (!TRADE_REBUILD_TYPES.has(found.building.type)) {
        throw new Error(`Internal planner error: expected BAZAAR/MARKET, found ${found.building.type}`);
      }
      found.province.buildings.splice(found.index, 1);
    }

    if (province.buildings.length >= province.buildingCap) {
      throw new Error(`Internal planner error: province ${province.id} has no free slot for FORESTRY`);
    }

    province.buildings.push({
      ...forestry,
      instanceId: `planned-forestry:${item.provinceId}`,
    });
  }

  return projected;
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

function isRequiredTechMissing(building: Building, completedResearch: string[], techKey: string): boolean {
  return getRequirementTech(building).includes(techKey) && !completedResearch.includes(techKey);
}

function validateForestryTemplate(
  forestry: Building,
  completedResearch: string[],
  ignoreForestingTech: boolean,
): void {
  if (forestry.buildable === false) {
    throw new Error('FORESTRY building is not buildable');
  }
  if (getRequirementBuilding(forestry)) {
    throw new Error('FORESTRY requires another building and cannot be built directly');
  }
  if (!isUniquePerProvince(forestry)) {
    throw new Error('FORESTRY is expected to be unique per province');
  }

  const missingTech = getRequirementTech(forestry).filter((tech) =>
    !completedResearch.includes(tech) &&
    !(ignoreForestingTech && tech === FORESTING_TECH),
  );
  if (missingTech.length > 0) {
    throw new Error(`Missing required research for FORESTRY: ${missingTech.join(', ')}`);
  }

  const allowedResources = getAllowedProvinceResources(forestry);
  if (allowedResources.length > 0 && !allowedResources.includes(TARGET_RESOURCE)) {
    throw new Error(`FORESTRY cannot be built on ${TARGET_RESOURCE} provinces`);
  }
}

function compareTradeReplacementCandidate(a: ProvinceBuilding, b: ProvinceBuilding): number {
  const priority = (type: string): number => {
    if (type === BAZAAR_TYPE) return 0;
    if (type === MARKET_TYPE) return 1;
    return 2;
  };
  const priorityDelta = priority(a.type) - priority(b.type);
  if (priorityDelta !== 0) return priorityDelta;

  const incomeDelta = parsePositiveNumber(a.income) - parsePositiveNumber(b.income);
  if (incomeDelta !== 0) return incomeDelta;

  return a.instanceId.localeCompare(b.instanceId);
}

function findTradeReplacementCandidate(province: ProvinceModel): ProvinceBuilding | null {
  const candidates = province.buildings
    .filter((building) =>
      TRADE_REBUILD_TYPES.has(building.type) &&
      building.destructible !== false &&
      !isSyntheticInstanceId(building.instanceId),
    )
    .sort(compareTradeReplacementCandidate);

  return candidates[0] ?? null;
}

function buildForestryPlan(params: {
  provincesAfterPending: ProvinceModel[];
  forestry: Building;
  maxTargets: number | null;
  actionLimit: number | null;
}): PlannedForestry[] {
  const plan: PlannedForestry[] = [];
  let plannedActionCount = 0;
  const forestryCost = buildingCost(params.forestry);
  const forestryIncome = parsePositiveNumber(params.forestry.income);
  const ordered = [...params.provincesAfterPending].sort((a, b) => a.id.localeCompare(b.id));

  for (const province of ordered) {
    if (params.maxTargets !== null && plan.length >= params.maxTargets) break;
    if (params.actionLimit !== null && plannedActionCount >= params.actionLimit) break;
    if (province.userId === null || province.type?.toLowerCase() === 'water') continue;
    if (province.resourceType !== TARGET_RESOURCE) continue;
    if (hasBuildingType(province, FORESTRY_TYPE)) continue;

    const freeSlots = Math.max(0, province.buildingCap - province.buildings.length);
    if (freeSlots > 0) {
      if (params.actionLimit !== null && plannedActionCount + 1 > params.actionLimit) continue;
      plan.push({
        kind: 'BUILD_EMPTY_SLOT',
        provinceId: province.id,
        regionId: province.regionId,
        landscape: province.landscape,
        resourceType: province.resourceType,
        buildingCap: province.buildingCap,
        buildingCountBefore: province.buildings.length,
        sourceIncome: 0,
        forestryIncome,
        cost: forestryCost,
        actionCount: 1,
      });
      plannedActionCount += 1;
      continue;
    }

    const source = findTradeReplacementCandidate(province);
    if (!source) continue;
    if (params.actionLimit !== null && plannedActionCount + 2 > params.actionLimit) continue;

    plan.push({
      kind: 'REBUILD_TRADE',
      provinceId: province.id,
      regionId: province.regionId,
      landscape: province.landscape,
      resourceType: province.resourceType,
      buildingCap: province.buildingCap,
      buildingCountBefore: province.buildings.length,
      sourceBuildingInstanceId: source.instanceId,
      sourceBuildingType: source.type,
      sourceIncome: parsePositiveNumber(source.income),
      forestryIncome,
      cost: REMOVE_COST + forestryCost,
      actionCount: 2,
    });
    plannedActionCount += 2;
  }

  return plan;
}

function countOwnedWoodWithoutForestry(provinces: ProvinceModel[]): number {
  return provinces.filter((province) =>
    province.userId !== null &&
    province.type?.toLowerCase() !== 'water' &&
    province.resourceType === TARGET_RESOURCE &&
    !hasBuildingType(province, FORESTRY_TYPE),
  ).length;
}

function countWoodForestry(provinces: ProvinceModel[]): number {
  return provinces.filter((province) =>
    province.userId !== null &&
    province.type?.toLowerCase() !== 'water' &&
    province.resourceType === TARGET_RESOURCE &&
    hasBuildingType(province, FORESTRY_TYPE),
  ).length;
}

function sumCost(plan: PlannedForestry[]): number {
  return plan.reduce((sum, action) => sum + action.cost, 0);
}

function sumActionCount(plan: PlannedForestry[]): number {
  return plan.reduce((sum, action) => sum + action.actionCount, 0);
}

function actionKey(action: PlannedForestry): string {
  return [
    action.kind,
    action.provinceId,
    action.sourceBuildingInstanceId ?? 'empty-slot',
  ].join(':');
}

function printPlanBuckets(plan: PlannedForestry[], showAll: boolean): void {
  const rows = [...plan];
  const limit = showAll ? rows.length : Math.min(rows.length, 40);

  for (const action of rows.slice(0, limit)) {
    const source = action.kind === 'REBUILD_TRADE'
      ? `remove ${action.sourceBuildingType} ${action.sourceBuildingInstanceId}, then build FORESTRY`
      : 'build FORESTRY in free slot';
    console.log(
      `  ${action.provinceId} (region=${action.regionId}, ${action.landscape}, ` +
      `buildings=${action.buildingCountBefore}/${action.buildingCap}): ${source}, cost=${action.cost}g`,
    );
  }

  if (rows.length > limit) {
    console.log(`  ... ${rows.length - limit} more province row(s). Use --show-all to print all.`);
  }
}

async function askConfirmation(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function queueAction(
  client: ApiClient,
  payload: unknown,
  userId: string,
  expectedType: ActionType,
): Promise<ActionQueueRow> {
  const queued = await client.post<ActionQueueRow>('/actions', payload);
  if (queued.userId !== userId) {
    throw new Error(`Server queued action ${queued.id} for unexpected user ${queued.userId}`);
  }
  if (queued.actionType !== expectedType) {
    throw new Error(`Server queued unexpected action type ${queued.actionType} for action ${queued.id}`);
  }
  return queued;
}

async function rollbackQueuedActions(client: ApiClient, queued: ActionQueueRow[]): Promise<void> {
  for (const action of [...queued].reverse()) {
    try {
      await client.delete(`/actions/pending/${action.id}`);
      console.log(`Rolled back queued action ${action.id}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.log(`Warning: failed to roll back action ${action.id}: ${message}`);
    }
  }
}

function assertSamePlan(expected: PlannedForestry[], actual: PlannedForestry[]): void {
  const expectedKeys = expected.map(actionKey).sort();
  const actualKeys = actual.map(actionKey).sort();

  if (expectedKeys.length !== actualKeys.length) {
    throw new Error(
      `Plan changed during confirmation: expected ${expectedKeys.length} target(s), found ${actualKeys.length}`,
    );
  }

  for (let i = 0; i < expectedKeys.length; i++) {
    if (expectedKeys[i] !== actualKeys[i]) {
      throw new Error(`Plan changed during confirmation: ${expectedKeys[i]} is now ${actualKeys[i]}`);
    }
  }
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

  const buildingsById = indexById(buildings);
  const buildingsByType = indexBuildingsByType(buildings);
  const forestry = buildingsByType.get(FORESTRY_TYPE);
  if (!forestry) throw new Error('FORESTRY building template not found');

  const completedResearch = user.completedResearch ?? [];
  validateForestryTemplate(forestry, completedResearch, options.ignoreForestingTech);
  const forestingTechMissing = isRequiredTechMissing(forestry, completedResearch, FORESTING_TECH);

  const provinces = mergeProvinceData(states, layouts);
  const ownedProvinces = provinces
    .filter((province) => province.userId === loggedInUser.id)
    .sort((a, b) => a.id.localeCompare(b.id));
  const provinceBuildingById = provinceBuildingIndex(ownedProvinces);
  const troopByKey = new Map(troopTypes.map((troopType) => [troopType.key, troopType]));
  const pendingCost = options.ignorePendingCost
    ? { total: 0, warnings: [] }
    : estimatePendingMoneyCost(pending, buildingsById, buildingsByType, provinceBuildingById, troopByKey);
  const pendingResearchActions = pending.filter((action) => action.actionType === 'RESEARCH');

  const provincesAfterPending = applyPendingActionsToProjection(
    ownedProvinces,
    pending,
    buildingsById,
    buildingsByType,
  );
  const remainingQueueSlots = Math.max(0, MAX_PENDING_ACTIONS_PER_USER - pending.length);

  const fullPlan = buildForestryPlan({
    provincesAfterPending,
    forestry,
    maxTargets: options.maxTargets,
    actionLimit: null,
  });
  const fullQueuedActionsNeeded = sumActionCount(fullPlan);
  const plan = buildForestryPlan({
    provincesAfterPending,
    forestry,
    maxTargets: options.maxTargets,
    actionLimit: remainingQueueSlots,
  });
  const provincesAfterPlan = applyPlannedForestry(provincesAfterPending, plan, forestry);

  const currentIncome = projectedBuildingIncome(ownedProvinces, completedResearch);
  const incomeAfterPending = projectedBuildingIncome(provincesAfterPending, completedResearch);
  const incomeAfterPlan = projectedBuildingIncome(provincesAfterPlan, completedResearch);
  const pendingIncomeDelta = incomeAfterPending - currentIncome;
  const rebuildIncomeDelta = incomeAfterPlan - incomeAfterPending;
  const apiProjectedIncome = money(user.projectedIncome);
  const currentMoney = money(user.money);
  const rebuildCost = sumCost(plan);
  const usableBudget = options.ignoreBudget
    ? Number.POSITIVE_INFINITY
    : Math.max(0, currentMoney + apiProjectedIncome - pendingCost.total - options.reserveGold);
  const queuedActionsNeeded = sumActionCount(plan);
  const directBuildCount = plan.filter((action) => action.kind === 'BUILD_EMPTY_SLOT').length;
  const rebuildCount = plan.filter((action) => action.kind === 'REBUILD_TRADE').length;
  const targetsNow = countOwnedWoodWithoutForestry(ownedProvinces);
  const targetsAfterPending = countOwnedWoodWithoutForestry(provincesAfterPending);
  const woodForestryAfterPending = countWoodForestry(provincesAfterPending);
  const woodForestryAfterPlan = countWoodForestry(provincesAfterPlan);

  console.log(`Authenticated as ${loggedInUser.login} (${loggedInUser.id})`);
  console.log(`API: ${options.apiUrl}`);
  console.log(`login.json: ${options.loginPath}`);
  console.log(
    `Targets: owned wood provinces without FORESTRY now=${targetsNow}, ` +
    `after existing pending=${targetsAfterPending}, planned=${plan.length}`,
  );
  console.log(
    `Plan mix: build-empty-slot=${directBuildCount}, rebuild BAZAAR/MARKET=${rebuildCount}, ` +
    `wood resource FORESTRY count ${woodForestryAfterPending} -> ${woodForestryAfterPlan}`,
  );
  console.log(
    `Money: current=${currentMoney}, projectedIncome=${apiProjectedIncome}, ` +
    `existingPendingCost=${pendingCost.total}, reserve=${options.reserveGold}, ` +
    `usableBudget=${Number.isFinite(usableBudget) ? usableBudget : 'ignored'}`,
  );
  console.log(
    `Queue: pending=${pending.length}/${MAX_PENDING_ACTIONS_PER_USER}, ` +
    `available=${remainingQueueSlots}, selected=${queuedActionsNeeded} action(s) ` +
    `(${rebuildCount} REMOVE + ${plan.length} BUILD)`,
  );
  if (fullQueuedActionsNeeded > queuedActionsNeeded) {
    console.log(
      `Queue limit applied: full plan needs ${fullQueuedActionsNeeded} action(s), ` +
      `selected ${queuedActionsNeeded} action(s) for this run.`,
    );
  }
  console.log(
    `Income forecast: existing pending building delta=${fmtSigned(pendingIncomeDelta)}/turn; ` +
    `this rebuild=${fmtSigned(rebuildIncomeDelta)}/turn; ` +
    `projectedIncome ${fmt(apiProjectedIncome)} -> ${fmt(apiProjectedIncome + rebuildIncomeDelta)}`,
  );
  console.log(
    `Plan cost: remove=${rebuildCount * REMOVE_COST}g, ` +
    `build=${plan.length * buildingCost(forestry)}g, total=${rebuildCost}g`,
  );

  for (const warning of pendingCost.warnings) console.log(`Warning: ${warning}`);
  if (options.ignoreForestingTech && forestingTechMissing) {
    console.log(
      `Warning: ${FORESTING_TECH} is not completed. Actions can be queued, ` +
      'but BUILD FORESTRY will fail at turn execution unless the tech is completed before then.',
    );
  }
  if (pendingResearchActions.length > 0) {
    console.log(
      `Warning: ${pendingResearchActions.length} pending RESEARCH action(s) found; ` +
      'income forecast uses currently completed research only.',
    );
  }

  if (plan.length === 0) {
    console.log(
      'Nothing to queue: no owned wood province can receive FORESTRY after existing pending actions. ' +
      'A full province must have a current removable BAZAAR or MARKET.',
    );
    return;
  }

  printPlanBuckets(plan, options.showAll);

  if (!options.ignoreBudget && usableBudget < rebuildCost) {
    throw new Error(
      `Not enough estimated money for full rebuild: need ${rebuildCost}g, usable ${usableBudget}g. ` +
      'Use --ignore-budget to queue anyway.',
    );
  }

  if (options.dryRun) {
    console.log('Dry run: no actions queued.');
    return;
  }

  if (!options.yes) {
    const answer = await askConfirmation(
      `Type REBUILD to queue ${queuedActionsNeeded} action(s) and change income by ${fmtSigned(rebuildIncomeDelta)}/turn: `,
    );
    if (answer !== 'REBUILD') {
      console.log('Aborted: confirmation did not match REBUILD.');
      return;
    }
  }

  const [freshUser, freshStates, freshLayouts, freshPending] = await Promise.all([
    client.get<UserDetails>(`/users/${loggedInUser.id}`),
    client.get<ProvinceState[]>('/provinces/state'),
    client.get<ProvinceLayout[]>('/provinces/layout'),
    client.get<ActionQueueRow[]>('/actions/pending'),
  ]);
  const freshCompletedResearch = freshUser.completedResearch ?? [];
  validateForestryTemplate(forestry, freshCompletedResearch, options.ignoreForestingTech);
  const freshOwnedProvinces = mergeProvinceData(freshStates, freshLayouts)
    .filter((province) => province.userId === loggedInUser.id)
    .sort((a, b) => a.id.localeCompare(b.id));
  const freshAfterPending = applyPendingActionsToProjection(
    freshOwnedProvinces,
    freshPending,
    buildingsById,
    buildingsByType,
  );
  const freshRemainingQueueSlots = Math.max(0, MAX_PENDING_ACTIONS_PER_USER - freshPending.length);
  const freshPlan = buildForestryPlan({
    provincesAfterPending: freshAfterPending,
    forestry,
    maxTargets: options.maxTargets,
    actionLimit: freshRemainingQueueSlots,
  });
  assertSamePlan(plan, freshPlan);

  const queued: ActionQueueRow[] = [];
  try {
    for (const item of plan) {
      if (item.kind === 'REBUILD_TRADE') {
        const remove = await queueAction(client, {
          type: 'REMOVE',
          actionData: {
            province_id: item.provinceId,
            province_building_id: item.sourceBuildingInstanceId,
          },
        }, loggedInUser.id, 'REMOVE');
        queued.push(remove);
        console.log(
          `Queued REMOVE ${remove.id}: ${item.sourceBuildingType} ` +
          `${item.sourceBuildingInstanceId} in province ${item.provinceId}`,
        );
      }

      const build = await queueAction(client, {
        type: 'BUILD',
        actionData: {
          province_id: item.provinceId,
          building_id: forestry.id,
        },
      }, loggedInUser.id, 'BUILD');
      queued.push(build);
      console.log(`Queued BUILD ${build.id}: FORESTRY in province ${item.provinceId}`);
    }
  } catch (error) {
    console.log('Queueing failed; attempting to roll back actions queued by this run.');
    await rollbackQueuedActions(client, queued);
    throw error;
  }

  console.log(
    `Done. Queued ${queued.length} action(s) for ${plan.length} wood FORESTRY target(s). ` +
    `Estimated income change: ${fmtSigned(rebuildIncomeDelta)}/turn.`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

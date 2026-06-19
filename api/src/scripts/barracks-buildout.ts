import * as fs from 'fs';
import * as path from 'path';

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

interface CliOptions {
  apiUrl: string;
  loginPath: string;
  polygonsPath: string;
  dryRun: boolean;
  ignoreBudget: boolean;
  ignorePendingCost: boolean;
  maxActions: number | null;
  reserveGold: number;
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
}

interface Building {
  id: string;
  type: string;
  name: string;
  cost: number | null;
  buildable?: boolean;
  upgradeTo?: string | null;
  upgrade_to?: string | null;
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
  polygon: string;
  type: string;
  landscape: string;
  resourceType: string | null;
  regionId: string;
  neighbors?: string[] | null;
}

interface ProvinceModel {
  id: string;
  polygon: string;
  type: string;
  landscape: string;
  resourceType: string | null;
  regionId: string;
  neighbors: string[];
  userId: string | null;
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

interface PendingCostResult {
  total: number;
  warnings: string[];
}

interface PolygonEntry {
  line: number;
  raw: string;
  normalized: string;
}

interface PlannedBuild {
  type: 'BUILD';
  provinceId: string;
  regionId: string;
  landscape: string;
  resourceType: string | null;
  buildingCap: number;
  projectedBuildingCountBefore: number;
  sequenceInProvince: number;
  buildingId: string;
  cost: number;
}

interface PlannedColonization {
  type: 'COLONIZE';
  provinceId: string;
  regionId: string;
  landscape: string;
  resourceType: string | null;
  cost: number;
}

type PlannedAction = PlannedBuild | PlannedColonization;

interface BarracksPlanResult {
  actions: PlannedAction[];
  freeSlotsAtStart: number;
  remainingBudget: number;
  skippedUncolonizedNotAdjacent: ProvinceModel[];
}

const DEFAULT_API_URL = 'http://localhost:3000';
const BARRACKS_TYPE = 'BARRACKS';
const MAX_PENDING_ACTIONS_PER_USER = 200;
const REMOVE_COST = 100;
const COLONIZE_COST = 500;
const PIETY_COST_TROOPS = new Set(['paladins']);

function printHelpAndExit(): never {
  console.log([
    'Usage: npm run buildout:barracks -- -- [options]',
    '',
    'Reads polygons.txt and login.json, finds matching provinces, and queues BARRACKS',
    'builds until each matched owned or uncolonized land province reaches its building cap.',
    'Uncolonized provinces are queued as COLONIZE first, then BARRACKS, when adjacent to owned/planned land.',
    '',
    'Options:',
    '  --polygons <path>           polygons.txt path. Defaults to api/src/scripts/polygons.txt.',
    '  --login <path>              login.json path. Defaults to api/src/scripts/login.json.',
    '  --api-url <url>             API root. Defaults to API_BASE_URL, VITE_API_BASE_URL, or http://localhost:3000.',
    '  --dry-run                   Print the plan without queueing actions.',
    '  --max-actions <number>      Queue at most this many actions, still capped by server pending limit.',
    '  --reserve-gold <number>     Keep this much gold unused after pending costs. Defaults to 0.',
    '  --ignore-pending-cost       Do not subtract already queued money costs from the budget.',
    '  --ignore-budget             Queue all planned builds even if current + projected money is insufficient.',
    '  --help                      Show this help.',
    '',
    'Examples:',
    '  npm run buildout:barracks -- -- --dry-run',
    '  npm run buildout:barracks -- -- --api-url http://localhost:3000 --dry-run',
    '  npm run buildout:barracks -- -- --api-url http://18.195.206.113/api --dry-run',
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

function defaultPolygonsPath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'src/scripts/polygons.txt'),
    path.resolve(__dirname, 'polygons.txt'),
    path.resolve(process.cwd(), 'api/src/scripts/polygons.txt'),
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
    polygonsPath: defaultPolygonsPath(),
    dryRun: false,
    ignoreBudget: false,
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

    if ((arg === '--polygons' || arg === '--polygons-file') && next) {
      options.polygonsPath = path.resolve(next);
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

    if (arg === '--ignore-budget') {
      options.ignoreBudget = true;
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
      options.reserveGold = parseNonNegativeInteger(next, '--reserve-gold');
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

function normalizePolygon(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function readPolygonEntries(polygonsPath: string): { entries: PolygonEntry[]; duplicateCount: number } {
  if (!fs.existsSync(polygonsPath)) {
    throw new Error(`polygons.txt not found: ${polygonsPath}`);
  }

  const seen = new Set<string>();
  const entries: PolygonEntry[] = [];
  let duplicateCount = 0;
  const lines = fs.readFileSync(polygonsPath, 'utf-8').split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].replace(/^\uFEFF/, '').trim();
    if (!raw || raw.startsWith('#')) continue;

    const normalized = normalizePolygon(raw);
    if (seen.has(normalized)) {
      duplicateCount++;
      continue;
    }

    seen.add(normalized);
    entries.push({ line: i + 1, raw, normalized });
  }

  if (entries.length === 0) {
    throw new Error(`No polygon lines found in ${polygonsPath}`);
  }

  return { entries, duplicateCount };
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

function indexById<T extends { id: string }>(items: T[]): Map<string, T> {
  return new Map(items.map((item) => [item.id, item]));
}

function indexBuildingsByType(buildings: Building[]): Map<string, Building> {
  return new Map(buildings.map((building) => [building.type, building]));
}

function mergeProvinceData(states: ProvinceState[], layouts: ProvinceLayout[]): ProvinceModel[] {
  const stateById = indexById(states);

  return layouts.map((layout) => {
    const state = stateById.get(layout.id);
    return {
      id: layout.id,
      polygon: layout.polygon,
      type: layout.type,
      landscape: layout.landscape,
      resourceType: layout.resourceType ?? null,
      regionId: layout.regionId,
      neighbors: layout.neighbors ?? [],
      userId: state?.userId ?? null,
      buildingCap: Math.max(0, Number(state?.buildingCap ?? 0)),
      buildings: (state?.buildings ?? []).map((building) => ({ ...building })),
    };
  });
}

function cloneProvinces(provinces: ProvinceModel[]): ProvinceModel[] {
  return provinces.map((province) => ({
    ...province,
    neighbors: [...province.neighbors],
    buildings: province.buildings.map((building) => ({ ...building })),
  }));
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

    if (action.actionType === 'COLONIZE') {
      const provinceId = data.province_id ?? data.provinceId;
      const province = typeof provinceId === 'string' ? projected.find((p) => p.id === provinceId) : undefined;
      if (province && province.type?.toLowerCase() !== 'water' && province.userId === null) {
        province.userId = action.userId;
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

function findMatchingProvinceIds(
  polygonEntries: PolygonEntry[],
  layouts: ProvinceLayout[],
): {
  matchedIds: string[];
  unmatched: PolygonEntry[];
  duplicateProvincePolygonCount: number;
  matchedLineByProvinceId: Map<string, number>;
} {
  const layoutsByPolygon = new Map<string, ProvinceLayout[]>();

  for (const layout of layouts) {
    const normalized = normalizePolygon(layout.polygon);
    const matches = layoutsByPolygon.get(normalized) ?? [];
    matches.push(layout);
    layoutsByPolygon.set(normalized, matches);
  }

  const matchedIds: string[] = [];
  const matchedIdSet = new Set<string>();
  const unmatched: PolygonEntry[] = [];
  const matchedLineByProvinceId = new Map<string, number>();
  let duplicateProvincePolygonCount = 0;

  for (const entry of polygonEntries) {
    const matches = layoutsByPolygon.get(entry.normalized) ?? [];
    if (matches.length === 0) {
      unmatched.push(entry);
      continue;
    }

    if (matches.length > 1) duplicateProvincePolygonCount += matches.length - 1;

    for (const layout of matches) {
      if (matchedIdSet.has(layout.id)) continue;

      matchedIdSet.add(layout.id);
      matchedIds.push(layout.id);
      matchedLineByProvinceId.set(layout.id, entry.line);
    }
  }

  return { matchedIds, unmatched, duplicateProvincePolygonCount, matchedLineByProvinceId };
}

function describeProvince(province: ProvinceModel): string {
  const resource = province.resourceType ? `, resource=${province.resourceType}` : '';
  return `${province.id} (region=${province.regionId}, ${province.landscape}${resource})`;
}

function isWaterProvince(province: ProvinceModel): boolean {
  return province.type?.toLowerCase() === 'water';
}

function isPlannedBuild(action: PlannedAction): action is PlannedBuild {
  return action.type === 'BUILD';
}

function isPlannedColonization(action: PlannedAction): action is PlannedColonization {
  return action.type === 'COLONIZE';
}

function countFreeSlots(provinces: ProvinceModel[]): number {
  return provinces.reduce(
    (sum, province) => sum + Math.max(0, province.buildingCap - province.buildings.length),
    0,
  );
}

function hasOwnedNeighbor(province: ProvinceModel, ownedProvinceIds: Set<string>): boolean {
  return province.neighbors.some((neighborId) => ownedProvinceIds.has(neighborId));
}

function buildBarracksPlan(params: {
  targetProvincesAfterPending: ProvinceModel[];
  allProvincesAfterPending: ProvinceModel[];
  matchedLineByProvinceId: Map<string, number>;
  barracks: Building;
  userId: string;
  actionLimit: number;
  budget: number;
}): BarracksPlanResult {
  const actions: PlannedAction[] = [];
  const skippedUncolonizedNotAdjacent: ProvinceModel[] = [];
  let remainingBudget = params.budget;
  let remainingActions = params.actionLimit;
  const barracksCost = buildingCost(params.barracks);
  const targetProvinces = cloneProvinces(params.targetProvincesAfterPending);
  const ownedProvinceIds = new Set(
    params.allProvincesAfterPending
      .filter((province) => province.userId === params.userId)
      .map((province) => province.id),
  );
  const ordered = targetProvinces.sort((a, b) => {
    const lineA = params.matchedLineByProvinceId.get(a.id) ?? Number.MAX_SAFE_INTEGER;
    const lineB = params.matchedLineByProvinceId.get(b.id) ?? Number.MAX_SAFE_INTEGER;
    if (lineA !== lineB) return lineA - lineB;
    return a.id.localeCompare(b.id);
  });
  const freeSlotsAtStart = countFreeSlots(ordered);

  for (const province of ordered) {
    if (remainingActions <= 0) break;

    if (province.userId === null) {
      const freeSlots = Math.max(0, province.buildingCap - province.buildings.length);
      if (freeSlots <= 0) continue;

      if (!hasOwnedNeighbor(province, ownedProvinceIds)) {
        skippedUncolonizedNotAdjacent.push(province);
        continue;
      }

      if (remainingActions < 2 || remainingBudget < COLONIZE_COST + barracksCost) {
        continue;
      }

      actions.push({
        type: 'COLONIZE',
        provinceId: province.id,
        regionId: province.regionId,
        landscape: province.landscape,
        resourceType: province.resourceType,
        cost: COLONIZE_COST,
      });
      remainingActions--;
      remainingBudget -= COLONIZE_COST;
      province.userId = params.userId;
      ownedProvinceIds.add(province.id);
    }

    if (province.userId !== params.userId) continue;

    let sequenceInProvince = 1;
    while (
      remainingActions > 0 &&
      remainingBudget >= barracksCost &&
      province.buildings.length < province.buildingCap
    ) {
      const projectedBuildingCountBefore = province.buildings.length;
      actions.push({
        type: 'BUILD',
        provinceId: province.id,
        regionId: province.regionId,
        landscape: province.landscape,
        resourceType: province.resourceType,
        buildingCap: province.buildingCap,
        projectedBuildingCountBefore,
        sequenceInProvince,
        buildingId: params.barracks.id,
        cost: barracksCost,
      });
      province.buildings.push({
        ...params.barracks,
        instanceId: `planned-build:${params.barracks.id}:${province.buildings.length + 1}`,
      });
      sequenceInProvince++;
      remainingActions--;
      remainingBudget -= barracksCost;
    }
  }

  return {
    actions,
    freeSlotsAtStart,
    remainingBudget,
    skippedUncolonizedNotAdjacent,
  };
}

function sumCost(plan: PlannedAction[]): number {
  return plan.reduce((sum, action) => sum + action.cost, 0);
}

function printColonizationPlan(plan: PlannedColonization[]): void {
  for (const action of plan) {
    const resource = action.resourceType ? `, resource=${action.resourceType}` : '';
    console.log(
      `  COLONIZE ${action.provinceId} (region=${action.regionId}, ${action.landscape}${resource}): ` +
      `${action.cost}g`,
    );
  }
}

function printProvinceBuckets(plan: PlannedBuild[]): void {
  const byProvince = new Map<string, PlannedBuild[]>();
  for (const action of plan) {
    const bucket = byProvince.get(action.provinceId) ?? [];
    bucket.push(action);
    byProvince.set(action.provinceId, bucket);
  }

  for (const [provinceId, actions] of byProvince) {
    const first = actions[0];
    const resource = first.resourceType ? `, resource=${first.resourceType}` : '';
    const from = first.projectedBuildingCountBefore;
    const to = first.projectedBuildingCountBefore + actions.length;
    console.log(
      `  ${provinceId} (region=${first.regionId}, ${first.landscape}${resource}): ` +
      `${actions.length} barracks, buildings ${from}/${first.buildingCap} -> ${to}/${first.buildingCap}`,
    );
  }
}

async function queuePlannedAction(client: ApiClient, action: PlannedAction, userId: string): Promise<ActionQueueRow> {
  const payload = action.type === 'COLONIZE'
    ? {
      type: 'COLONIZE',
      actionData: {
        province_id: action.provinceId,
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

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const credentials = readLoginConfig(options.loginPath);
  const { entries: polygonEntries, duplicateCount } = readPolygonEntries(options.polygonsPath);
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

  const barracks = buildings.find((building) => building.type === BARRACKS_TYPE);
  if (!barracks) throw new Error('BARRACKS building template not found');
  if (barracks.buildable === false) throw new Error('BARRACKS building is not buildable');

  const buildingsById = indexById(buildings);
  const buildingsByType = indexBuildingsByType(buildings);
  const provinces = mergeProvinceData(states, layouts);
  const provinceById = indexById(provinces);
  const ownedProvinces = provinces.filter((province) => province.userId === loggedInUser.id);
  const provinceBuildingById = provinceBuildingIndex(ownedProvinces);
  const troopByKey = new Map(troopTypes.map((troopType) => [troopType.key, troopType]));
  const { matchedIds, unmatched, duplicateProvincePolygonCount, matchedLineByProvinceId } =
    findMatchingProvinceIds(polygonEntries, layouts);

  const matchedProvinces = matchedIds
    .map((id) => provinceById.get(id))
    .filter((province): province is ProvinceModel => Boolean(province));

  const skippedWater = matchedProvinces.filter(isWaterProvince);
  const skippedOwnedByOther = matchedProvinces.filter(
    (province) => !isWaterProvince(province) && province.userId !== null && province.userId !== loggedInUser.id,
  );
  const targetBeforePending = matchedProvinces.filter(
    (province) => !isWaterProvince(province) && (province.userId === loggedInUser.id || province.userId === null),
  );

  const allProvincesAfterPending = applyPendingActionsToProjection(
    provinces,
    pending,
    buildingsById,
    buildingsByType,
  );
  const provinceAfterPendingById = indexById(allProvincesAfterPending);
  const targetProvincesAfterPending = targetBeforePending
    .map((province) => provinceAfterPendingById.get(province.id))
    .filter((province): province is ProvinceModel => Boolean(province));

  const pendingCost = options.ignorePendingCost
    ? { total: 0, warnings: [] }
    : estimatePendingMoneyCost(pending, buildingsById, buildingsByType, provinceBuildingById, troopByKey);

  const currentMoney = money(user.money);
  const projectedIncome = money(user.projectedIncome);
  const usableBudget = options.ignoreBudget
    ? Number.POSITIVE_INFINITY
    : Math.max(0, currentMoney + projectedIncome - pendingCost.total - options.reserveGold);
  const barracksCost = buildingCost(barracks);
  const remainingQueueSlots = Math.max(0, MAX_PENDING_ACTIONS_PER_USER - pending.length);
  const actionLimit = Math.max(
    0,
    Math.min(
      remainingQueueSlots,
      options.maxActions ?? Number.MAX_SAFE_INTEGER,
    ),
  );

  const planResult = buildBarracksPlan({
    targetProvincesAfterPending,
    allProvincesAfterPending,
    matchedLineByProvinceId,
    barracks,
    userId: loggedInUser.id,
    actionLimit,
    budget: usableBudget,
  });
  const plan = planResult.actions;
  const plannedColonizations = plan.filter(isPlannedColonization);
  const plannedBuilds = plan.filter(isPlannedBuild);

  console.log(`Authenticated as ${loggedInUser.login} (${loggedInUser.id})`);
  console.log(`API: ${options.apiUrl}`);
  console.log(`login.json: ${options.loginPath}`);
  console.log(`polygons.txt: ${options.polygonsPath}`);
  console.log(
    `Polygons: ${polygonEntries.length} unique line(s), ${duplicateCount} duplicate line(s), ` +
    `${matchedProvinces.length} matched province(s), ${unmatched.length} unmatched`,
  );
  if (duplicateProvincePolygonCount > 0) {
    console.log(`Warning: ${duplicateProvincePolygonCount} duplicate province polygon match(es) found in layout`);
  }
  if (skippedWater.length > 0) {
    console.log(`Skipped water provinces: ${skippedWater.map(describeProvince).join('; ')}`);
  }
  if (skippedOwnedByOther.length > 0) {
    console.log(`Skipped provinces owned by other users: ${skippedOwnedByOther.map(describeProvince).join('; ')}`);
  }
  if (planResult.skippedUncolonizedNotAdjacent.length > 0) {
    console.log(
      `Skipped uncolonized provinces not adjacent to owned/planned land: ` +
      planResult.skippedUncolonizedNotAdjacent.map(describeProvince).join('; '),
    );
  }
  if (unmatched.length > 0) {
    console.log(`Unmatched polygon lines: ${unmatched.map((entry) => entry.line).join(', ')}`);
  }
  for (const warning of pendingCost.warnings) {
    console.log(`Warning: ${warning}`);
  }

  console.log(
    `Money: current=${currentMoney}, projectedIncome=${projectedIncome}, ` +
    `existingPendingCost=${pendingCost.total}, reserve=${options.reserveGold}, ` +
    `usableBudget=${Number.isFinite(usableBudget) ? usableBudget : 'ignored'}`,
  );
  console.log(
    `Target provinces=${targetProvincesAfterPending.length}, free slots after pending=${planResult.freeSlotsAtStart}, ` +
    `pending actions=${pending.length}/${MAX_PENDING_ACTIONS_PER_USER}, actionLimit=${actionLimit}`,
  );
  console.log(
    `Plan: colonize=${plannedColonizations.length} (${sumCost(plannedColonizations)}g), ` +
    `barracks=${plannedBuilds.length} (${sumCost(plannedBuilds)}g), ` +
    `total=${sumCost(plan)}g, remainingBudget=${Number.isFinite(planResult.remainingBudget) ? planResult.remainingBudget : 'ignored'}`,
  );

  if (plan.length === 0) {
    if (matchedProvinces.length === 0) {
      console.log('Nothing to queue: no province polygon matched polygons.txt.');
    } else if (targetBeforePending.length === 0) {
      console.log('Nothing to queue: no matched land province is owned by this user or uncolonized.');
    } else if (remainingQueueSlots === 0) {
      console.log('Nothing to queue: action queue is full.');
    } else if (!options.ignoreBudget && usableBudget < barracksCost && planResult.freeSlotsAtStart > 0) {
      console.log('Nothing to queue: usable budget is below one barracks cost.');
    } else if (
      planResult.skippedUncolonizedNotAdjacent.length > 0 &&
      planResult.skippedUncolonizedNotAdjacent.length === targetProvincesAfterPending.length
    ) {
      console.log('Nothing to queue: matched uncolonized provinces are not adjacent to owned or planned land.');
    } else {
      console.log('Nothing to queue: matched target provinces are already at building cap or cannot fit the current budget/action limit.');
    }
    return;
  }

  if (plannedColonizations.length > 0) {
    printColonizationPlan(plannedColonizations);
  }
  printProvinceBuckets(plannedBuilds);

  if (options.dryRun) {
    console.log('Dry run: no actions queued.');
    return;
  }

  let queuedCount = 0;
  for (const action of plan) {
    const queued = await queuePlannedAction(client, action, loggedInUser.id);
    queuedCount++;
    if (action.type === 'COLONIZE') {
      console.log(
        `Queued ${queued.actionType} ${queued.id}: province ${action.provinceId} ` +
        `(region=${action.regionId})`,
      );
    } else {
      console.log(
        `Queued ${queued.actionType} ${queued.id}: BARRACKS in province ${action.provinceId} ` +
        `(region=${action.regionId}, slot ${action.projectedBuildingCountBefore + 1}/${action.buildingCap})`,
      );
    }
  }

  console.log(`Done. Queued ${queuedCount} action(s).`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

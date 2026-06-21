import * as fs from 'fs';
import * as path from 'path';
import {
  computeBuildingCap,
  INCOME_RESEARCH_EFFECTS,
  UPKEEP_RESEARCH_EFFECTS,
} from '../techs/research-effects';

interface LoginConfig {
  login: string;
  password: string;
}

type SortMode = 'potential' | 'size' | 'name';
type TechMode = 'all' | 'none';

interface CliOptions {
  apiUrl: string;
  buildingsUrl: string;
  loginPath: string;
  outPath?: string;
  sort: SortMode;
  techMode: TechMode;
  limit: number | null;
  includeUnowned: boolean;
}

interface AuthUser {
  id: string;
  login: string;
  role?: string | null;
}

interface Country {
  id: string;
  countryName: string;
  color: string | null;
  className: string | null;
}

interface Building {
  id?: string;
  type: string;
  name?: string;
  income: number | string | null;
  upkeep: number | string | null;
  buildable?: boolean;
  upgradeTo?: string | null;
  upgrade_to?: string | null;
  requirementBuilding?: string | null;
  requirement_building?: string | null;
  uniquePerProvince?: boolean;
  unique_per_province?: boolean;
  allowedProvinceResources?: string[] | null;
  allowed_province_resources?: string[] | null;
}

interface ProvinceBuilding extends Building {
  instanceId?: string;
}

interface ProvinceState {
  id: string;
  userId: string | null;
  buildings?: ProvinceBuilding[];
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

interface EconomyTotals {
  incomeTotal: number;
  farmGardenIncome: number;
  barracksCount: number;
  capitalCount: number;
  buildingUpkeep: number;
}

interface BuildingCandidate {
  building: Building;
  grossIncome: number;
  upkeep: number;
  netIncome: number;
  uniquePerProvince: boolean;
}

interface ProvincePotential {
  totals: EconomyTotals;
  selectedBuildings: string[];
}

interface CountrySummary {
  country: Country;
  provinceCount: number;
  landProvinceCount: number;
  waterProvinceCount: number;
  buildingSlots: number;
  resourceCounts: Map<string, number>;
  baseGrossIncome: number;
  baseBuildingUpkeep: number;
  baseNetIncome: number;
  potentialGrossIncome: number;
  potentialBuildingUpkeep: number;
  potentialNetIncome: number;
  potentialNetIncomeWithoutTradeHouse: number;
  potentialNetPerLandProvince: number;
  idealBuildoutCounts: Map<string, number>;
  rankByPotentialIncome: number;
  rankBySize: number;
}

const DEFAULT_API_URL = 'http://18.195.206.113/api';
const API_ROOT = path.resolve(__dirname, '../..');
const UTF8_BOM = '\uFEFF';

const MINE_INCOME_BY_RESOURCE: Record<string, number> = {
  stone: 75,
  iron: 125,
  gold: 300,
};

const BUILDING_UPKEEP_TYPES = new Set(['FORT', 'BARRACKS', 'ARMORY']);
const TRADE_HOUSE_BUILDING_TYPE = 'TRADE_HOUSE';
const POTENTIAL_RESEARCH_KEYS = [
  ...Object.keys(INCOME_RESEARCH_EFFECTS),
  ...Object.keys(UPKEEP_RESEARCH_EFFECTS),
];

function printHelpAndExit(): never {
  console.log([
    'Usage: npm run report:countries -- -- [options]',
    '',
    'Logs in through login.json, fetches all countries and provinces from the API,',
    'ranks countries by owned land size and maximum theoretical building income,',
    'and exports a CSV report.',
    '',
    'Options:',
    '  --login <path>              login.json path. Defaults to api/src/scripts/login.json.',
    '  --api-url <url>             API root. Defaults to API_BASE_URL, VITE_API_BASE_URL, or the test API.',
    '  --buildings-url <url>       Live buildings endpoint. Defaults to http://18.195.206.113/api/buildings.',
    '  --out <path>                CSV output path. Relative paths resolve from api/.',
    '  --sort <potential|size|name> Sort CSV rows. Defaults to potential.',
    '  --limit <number>            Export only the first N rows after sorting.',
    '  --tech-mode <all|none>      Apply all known income/upkeep tech effects, or none. Defaults to all.',
    '  --include-unowned           Include unowned land as a synthetic "Unowned" row.',
    '  --help                      Show this help.',
    '',
    'Examples:',
    '  npm run report:countries -- -- --api-url http://18.195.206.113/api',
    '  npm run report:countries -- -- --out logs/country-potential.csv --sort size',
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

function normalizeEndpointUrl(value: string): string {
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
  const defaultApiUrl = normalizeApiUrl(
    process.env.API_BASE_URL || process.env.VITE_API_BASE_URL || DEFAULT_API_URL,
  );
  let buildingsUrlWasSet = Boolean(process.env.BUILDINGS_API_URL);
  const options: CliOptions = {
    apiUrl: defaultApiUrl,
    buildingsUrl: normalizeEndpointUrl(process.env.BUILDINGS_API_URL || `${defaultApiUrl}/buildings`),
    loginPath: defaultLoginPath(),
    sort: 'potential',
    techMode: 'all',
    limit: null,
    includeUnowned: false,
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
      if (!buildingsUrlWasSet) {
        options.buildingsUrl = normalizeEndpointUrl(`${options.apiUrl}/buildings`);
      }
      i++;
      continue;
    }

    if (arg === '--buildings-url' && next) {
      options.buildingsUrl = normalizeEndpointUrl(next);
      buildingsUrlWasSet = true;
      i++;
      continue;
    }

    if (arg === '--out' && next) {
      options.outPath = next;
      i++;
      continue;
    }

    if (arg === '--sort' && next) {
      if (!['potential', 'size', 'name'].includes(next)) {
        throw new Error('--sort must be one of: potential, size, name');
      }
      options.sort = next as SortMode;
      i++;
      continue;
    }

    if (arg === '--tech-mode' && next) {
      if (!['all', 'none'].includes(next)) {
        throw new Error('--tech-mode must be one of: all, none');
      }
      options.techMode = next as TechMode;
      i++;
      continue;
    }

    if (arg === '--limit' && next) {
      options.limit = parsePositiveInteger(next, '--limit');
      i++;
      continue;
    }

    if (arg === '--include-unowned') {
      options.includeUnowned = true;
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

class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly statusText: string,
    message: string,
  ) {
    super(`HTTP ${status} ${statusText}: ${message}`);
  }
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

  async getUrl<T>(url: string): Promise<T> {
    const response = await fetch(url, {
      headers: this.authHeaders(),
    });
    return this.parseResponse<T>(response);
  }

  private authHeaders(): Record<string, string> {
    if (!this.cookieHeader) throw new Error('Not authenticated');
    return {
      Cookie: this.cookieHeader,
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
    };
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
      throw new HttpError(response.status, response.statusText, `${message}${apiPrefixHint}`);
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

function parsePositiveNumber(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n >= 0 ? n : 0;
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

function addToMap(map: Map<string, number>, key: string, amount: number): void {
  if (!key || amount === 0) return;
  map.set(key, (map.get(key) ?? 0) + amount);
}

function getUpgradeTo(building: Building): string | null {
  return building.upgradeTo ?? building.upgrade_to ?? null;
}

function getRequirementBuilding(building: Building): string | null {
  return building.requirementBuilding ?? building.requirement_building ?? null;
}

function getAllowedProvinceResources(building: Building): string[] {
  return building.allowedProvinceResources ?? building.allowed_province_resources ?? [];
}

function isUniquePerProvince(building: Building): boolean {
  return Boolean(building.uniquePerProvince ?? building.unique_per_province);
}

function provinceResourceAllows(building: Building, province: ProvinceModel): boolean {
  const allowed = getAllowedProvinceResources(building);
  return allowed.length === 0 || allowed.includes(province.resourceType ?? '');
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
      totals.incomeTotal += MINE_INCOME_BY_RESOURCE[province.resourceType ?? ''] ?? 0;
      break;
    default:
      totals.incomeTotal += parsePositiveNumber(building.income);
  }

  if (BUILDING_UPKEEP_TYPES.has(building.type)) {
    totals.buildingUpkeep += parsePositiveNumber(building.upkeep);
  }

  return totals;
}

function projectedIncome(totals: EconomyTotals, provinceCount: number, techMode: TechMode): number {
  const ctx = {
    incomeTotal: totals.incomeTotal,
    barracksCount: totals.barracksCount,
    farmGardenIncome: totals.farmGardenIncome,
    provinceCount,
    capitalCount: totals.capitalCount,
  };

  if (techMode === 'all') {
    for (const techKey of POTENTIAL_RESEARCH_KEYS) {
      INCOME_RESEARCH_EFFECTS[techKey]?.(ctx);
    }
  }

  return ctx.incomeTotal;
}

function projectedUpkeep(buildingUpkeep: number, techMode: TechMode): number {
  const ctx = { totalUpkeep: buildingUpkeep };

  if (techMode === 'all') {
    for (const techKey of POTENTIAL_RESEARCH_KEYS) {
      UPKEEP_RESEARCH_EFFECTS[techKey]?.(ctx);
    }
  }

  return ctx.totalUpkeep;
}

function summarizeBuildingCounts(buildings: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const type of buildings) {
    addToMap(counts, type, 1);
  }
  return counts;
}

function formatCounts(counts: Map<string, number>): string {
  return [...counts.entries()]
    .sort((a, b) => {
      const countDelta = b[1] - a[1];
      if (countDelta !== 0) return countDelta;
      return a[0].localeCompare(b[0]);
    })
    .map(([key, count]) => `${key}:${count}`)
    .join(';');
}

function makeBuildingCandidate(building: Building, province: ProvinceModel): BuildingCandidate {
  const totals = buildingEconomyContribution(building, province);
  const grossIncome = totals.incomeTotal;
  const upkeep = totals.buildingUpkeep;
  return {
    building,
    grossIncome,
    upkeep,
    netIncome: grossIncome - upkeep,
    uniquePerProvince: isUniquePerProvince(building),
  };
}

function reachableFinalBuildings(
  root: Building,
  province: ProvinceModel,
  buildingsByType: Map<string, Building>,
): Building[] {
  const result: Building[] = [];
  let current: Building | undefined = root;
  const seen = new Set<string>();

  while (current && !seen.has(current.type)) {
    seen.add(current.type);
    if (provinceResourceAllows(current, province)) {
      result.push(current);
    }

    const nextType = getUpgradeTo(current);
    const next = nextType ? buildingsByType.get(nextType) : undefined;
    if (!next || getRequirementBuilding(next) !== current.type || !provinceResourceAllows(next, province)) {
      break;
    }
    current = next;
  }

  return result;
}

function candidateBuildingsForProvince(
  province: ProvinceModel,
  buildings: Building[],
  buildingsByType: Map<string, Building>,
  excludedBuildingTypes = new Set<string>(),
): BuildingCandidate[] {
  const candidatesByType = new Map<string, BuildingCandidate>();

  for (const root of buildings) {
    if (root.type === 'CAPITAL') continue;
    if (excludedBuildingTypes.has(root.type)) continue;
    if (root.buildable === false) continue;
    if (getRequirementBuilding(root)) continue;
    if (!provinceResourceAllows(root, province)) continue;

    for (const finalBuilding of reachableFinalBuildings(root, province, buildingsByType)) {
      if (excludedBuildingTypes.has(finalBuilding.type)) continue;
      const candidate = makeBuildingCandidate(finalBuilding, province);
      if (candidate.netIncome <= 0 && candidate.grossIncome <= 0) continue;

      const existing = candidatesByType.get(finalBuilding.type);
      if (!existing || candidate.netIncome > existing.netIncome) {
        candidatesByType.set(finalBuilding.type, candidate);
      }
    }
  }

  return [...candidatesByType.values()];
}

function bestProvincePotential(
  province: ProvinceModel,
  buildings: Building[],
  buildingsByType: Map<string, Building>,
  excludedBuildingTypes = new Set<string>(),
): ProvincePotential {
  let totals = emptyEconomyTotals();
  const selectedBuildings: string[] = [];
  const usedUniqueTypes = new Set<string>();

  for (const building of province.buildings ?? []) {
    if (building.type !== 'CAPITAL') continue;
    totals = addEconomyTotals(totals, buildingEconomyContribution(building, province));
    selectedBuildings.push(building.type);
    if (isUniquePerProvince(building)) usedUniqueTypes.add(building.type);
  }

  const openSlots = Math.max(0, province.buildingCap - selectedBuildings.length);
  if (openSlots === 0) {
    return { totals, selectedBuildings };
  }

  const candidates = candidateBuildingsForProvince(province, buildings, buildingsByType, excludedBuildingTypes)
    .filter((candidate) => !usedUniqueTypes.has(candidate.building.type))
    .sort((a, b) => {
      const netDelta = b.netIncome - a.netIncome;
      if (netDelta !== 0) return netDelta;
      const grossDelta = b.grossIncome - a.grossIncome;
      if (grossDelta !== 0) return grossDelta;
      return a.building.type.localeCompare(b.building.type);
    });

  const bestRepeatable = candidates.find((candidate) => !candidate.uniquePerProvince);
  const selectedCandidates: BuildingCandidate[] = [];

  for (const candidate of candidates) {
    if (selectedCandidates.length >= openSlots) break;
    if (!candidate.uniquePerProvince) continue;
    if (!bestRepeatable || candidate.netIncome > bestRepeatable.netIncome) {
      selectedCandidates.push(candidate);
      usedUniqueTypes.add(candidate.building.type);
    }
  }

  while (bestRepeatable && selectedCandidates.length < openSlots) {
    selectedCandidates.push(bestRepeatable);
  }

  for (const candidate of selectedCandidates) {
    totals = addEconomyTotals(totals, buildingEconomyContribution(candidate.building, province));
    selectedBuildings.push(candidate.building.type);
  }

  return { totals, selectedBuildings };
}

function normalizeCountry(row: any): Country {
  const countryName = row.countryName ?? row.country_name ?? row.login ?? row.id;
  return {
    id: String(row.id),
    countryName: String(countryName),
    color: row.color == null ? null : String(row.color),
    className: row.class == null ? null : String(row.class),
  };
}

async function fetchCountries(client: ApiClient): Promise<{ countries: Country[]; source: string }> {
  try {
    const adminUsers = await client.get<any[]>('/admin/users');
    return { countries: adminUsers.map(normalizeCountry), source: '/admin/users' };
  } catch (error) {
    if (!(error instanceof HttpError) || (error.status !== 403 && error.status !== 404)) {
      throw error;
    }
  }

  const publicUsers = await client.get<any[]>('/users');
  return { countries: publicUsers.map(normalizeCountry), source: '/users' };
}

function mergeProvinceData(states: ProvinceState[], layouts: ProvinceLayout[]): ProvinceModel[] {
  const stateById = new Map(states.map((state) => [state.id, state]));

  return layouts.map((layout) => {
    const state = stateById.get(layout.id);
    return {
      id: layout.id,
      userId: state?.userId ?? null,
      type: layout.type,
      landscape: layout.landscape,
      resourceType: layout.resourceType ?? null,
      buildingCap: Math.max(0, computeBuildingCap(layout.landscape, [])),
      buildings: (state?.buildings ?? []).map((building) => ({ ...building })),
    };
  });
}

function collectResources(provinces: ProvinceModel[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const province of provinces) {
    if (province.type === 'water') continue;
    addToMap(counts, province.resourceType ?? 'none', 1);
  }
  return counts;
}

function summarizeCountry(params: {
  country: Country;
  provinces: ProvinceModel[];
  buildings: Building[];
  buildingsByType: Map<string, Building>;
  techMode: TechMode;
}): CountrySummary {
  const landProvinces = params.provinces.filter((province) => province.type !== 'water');
  const waterProvinceCount = params.provinces.length - landProvinces.length;
  const idealBuildoutCounts = new Map<string, number>();
  let totals = emptyEconomyTotals();
  let totalsWithoutTradeHouse = emptyEconomyTotals();
  let buildingSlots = 0;
  const withoutTradeHouse = new Set([TRADE_HOUSE_BUILDING_TYPE]);

  for (const province of landProvinces) {
    buildingSlots += province.buildingCap;
    const potential = bestProvincePotential(province, params.buildings, params.buildingsByType);
    const potentialWithoutTradeHouse = bestProvincePotential(
      province,
      params.buildings,
      params.buildingsByType,
      withoutTradeHouse,
    );
    totals = addEconomyTotals(totals, potential.totals);
    totalsWithoutTradeHouse = addEconomyTotals(totalsWithoutTradeHouse, potentialWithoutTradeHouse.totals);

    for (const [type, count] of summarizeBuildingCounts(potential.selectedBuildings)) {
      addToMap(idealBuildoutCounts, type, count);
    }
  }

  const baseGrossIncome = totals.incomeTotal;
  const baseBuildingUpkeep = totals.buildingUpkeep;
  const baseNetIncome = baseGrossIncome - baseBuildingUpkeep;
  const potentialGrossIncome = projectedIncome(totals, landProvinces.length, params.techMode);
  const potentialBuildingUpkeep = projectedUpkeep(totals.buildingUpkeep, params.techMode);
  const potentialNetIncome = potentialGrossIncome - potentialBuildingUpkeep;
  const potentialGrossIncomeWithoutTradeHouse = projectedIncome(
    totalsWithoutTradeHouse,
    landProvinces.length,
    params.techMode,
  );
  const potentialBuildingUpkeepWithoutTradeHouse = projectedUpkeep(
    totalsWithoutTradeHouse.buildingUpkeep,
    params.techMode,
  );
  const potentialNetIncomeWithoutTradeHouse =
    potentialGrossIncomeWithoutTradeHouse - potentialBuildingUpkeepWithoutTradeHouse;

  return {
    country: params.country,
    provinceCount: params.provinces.length,
    landProvinceCount: landProvinces.length,
    waterProvinceCount,
    buildingSlots,
    resourceCounts: collectResources(landProvinces),
    baseGrossIncome,
    baseBuildingUpkeep,
    baseNetIncome,
    potentialGrossIncome,
    potentialBuildingUpkeep,
    potentialNetIncome,
    potentialNetIncomeWithoutTradeHouse,
    potentialNetPerLandProvince:
      landProvinces.length > 0 ? potentialNetIncome / landProvinces.length : 0,
    idealBuildoutCounts,
    rankByPotentialIncome: 0,
    rankBySize: 0,
  };
}

function assignRanks(summaries: CountrySummary[]): void {
  const byPotential = [...summaries].sort(compareByPotential);
  byPotential.forEach((summary, index) => {
    summary.rankByPotentialIncome = index + 1;
  });

  const bySize = [...summaries].sort(compareBySize);
  bySize.forEach((summary, index) => {
    summary.rankBySize = index + 1;
  });
}

function compareByPotential(a: CountrySummary, b: CountrySummary): number {
  const potentialDelta = b.potentialNetIncome - a.potentialNetIncome;
  if (potentialDelta !== 0) return potentialDelta;
  return compareBySize(a, b);
}

function compareBySize(a: CountrySummary, b: CountrySummary): number {
  const landDelta = b.landProvinceCount - a.landProvinceCount;
  if (landDelta !== 0) return landDelta;
  const slotsDelta = b.buildingSlots - a.buildingSlots;
  if (slotsDelta !== 0) return slotsDelta;
  return a.country.countryName.localeCompare(b.country.countryName);
}

function compareByName(a: CountrySummary, b: CountrySummary): number {
  return a.country.countryName.localeCompare(b.country.countryName);
}

function sortedSummaries(summaries: CountrySummary[], sort: SortMode): CountrySummary[] {
  const rows = [...summaries];
  if (sort === 'size') return rows.sort(compareBySize);
  if (sort === 'name') return rows.sort(compareByName);
  return rows.sort(compareByPotential);
}

function resolveOutputPath(cliPath: string | undefined): string {
  if (cliPath) {
    return path.isAbsolute(cliPath) ? cliPath : path.join(API_ROOT, cliPath);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(API_ROOT, 'logs', `country-potential-${stamp}.csv`);
}

function csvEscape(value: unknown): string {
  const text = value == null ? '' : String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

function csvNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function buildCsv(summaries: CountrySummary[], resourceKeys: string[], options: CliOptions): string {
  const headers = [
    'rankByPotentialIncome',
    'rankBySize',
    'countryId',
    'countryName',
    'class',
    'color',
    'provinceCount',
    'landProvinceCount',
    'waterProvinceCount',
    'buildingSlots',
    'potentialNetIncome',
    'potentialNetIncomeWithoutTradeHouse',
    'potentialGrossIncome',
    'potentialBuildingUpkeep',
    'potentialNetPerLandProvince',
    'baseNetIncomeBeforeTech',
    'baseGrossIncomeBeforeTech',
    'baseBuildingUpkeepBeforeTech',
    ...resourceKeys.map((resource) => `resource_${resource}`),
    'idealBuildout',
    'techMode',
  ];

  const rows = sortedSummaries(summaries, options.sort)
    .slice(0, options.limit ?? undefined)
    .map((summary) => [
      summary.rankByPotentialIncome,
      summary.rankBySize,
      summary.country.id,
      summary.country.countryName,
      summary.country.className ?? '',
      summary.country.color ?? '',
      summary.provinceCount,
      summary.landProvinceCount,
      summary.waterProvinceCount,
      summary.buildingSlots,
      csvNumber(summary.potentialNetIncome),
      csvNumber(summary.potentialNetIncomeWithoutTradeHouse),
      csvNumber(summary.potentialGrossIncome),
      csvNumber(summary.potentialBuildingUpkeep),
      csvNumber(summary.potentialNetPerLandProvince),
      csvNumber(summary.baseNetIncome),
      csvNumber(summary.baseGrossIncome),
      csvNumber(summary.baseBuildingUpkeep),
      ...resourceKeys.map((resource) => summary.resourceCounts.get(resource) ?? 0),
      formatCounts(summary.idealBuildoutCounts),
      options.techMode,
    ]);

  return [
    headers.map(csvEscape).join(','),
    ...rows.map((row) => row.map(csvEscape).join(',')),
  ].join('\n') + '\n';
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

  const [{ countries, source }, states, layouts, buildings] = await Promise.all([
    fetchCountries(client),
    client.get<ProvinceState[]>('/provinces/state'),
    client.get<ProvinceLayout[]>('/provinces/layout'),
    client.getUrl<Building[]>(options.buildingsUrl),
  ]);

  const provinces = mergeProvinceData(states, layouts);
  const buildingsByType = new Map(buildings.map((building) => [building.type, building]));
  const provincesByOwner = new Map<string, ProvinceModel[]>();
  const unownedProvinces: ProvinceModel[] = [];

  for (const province of provinces) {
    if (!province.userId) {
      unownedProvinces.push(province);
      continue;
    }

    const list = provincesByOwner.get(province.userId) ?? [];
    list.push(province);
    provincesByOwner.set(province.userId, list);
  }

  const reportCountries = [...countries];
  if (options.includeUnowned) {
    reportCountries.push({
      id: '__unowned',
      countryName: 'Unowned',
      color: null,
      className: null,
    });
    provincesByOwner.set('__unowned', unownedProvinces);
  }

  const summaries = reportCountries.map((country) => summarizeCountry({
    country,
    provinces: provincesByOwner.get(country.id) ?? [],
    buildings,
    buildingsByType,
    techMode: options.techMode,
  }));
  assignRanks(summaries);

  const resourceKeys = [...new Set(
    provinces
      .filter((province) => province.type !== 'water')
      .map((province) => province.resourceType ?? 'none'),
  )].sort();

  const outPath = resolveOutputPath(options.outPath);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, UTF8_BOM + buildCsv(summaries, resourceKeys, options), 'utf-8');

  const exportedCount = Math.min(summaries.length, options.limit ?? summaries.length);
  const sorted = sortedSummaries(summaries, options.sort);
  const top = sorted[0];

  console.log(`Authenticated as ${loggedInUser.login} (${loggedInUser.id})`);
  console.log(`API: ${options.apiUrl}`);
  console.log(`Buildings source: ${options.buildingsUrl} (${buildings.length} rows)`);
  console.log(`Countries source: ${source}`);
  console.log(`Provinces fetched: ${provinces.length}; countries exported: ${exportedCount}/${summaries.length}`);
  console.log(`Potential model: ideal per-province buildout, techMode=${options.techMode}, sort=${options.sort}`);
  if (top) {
    console.log(
      `Top row: #${top.rankByPotentialIncome} ${top.country.countryName} ` +
      `land=${top.landProvinceCount}, potentialNet=${csvNumber(top.potentialNetIncome)}`,
    );
  }
  console.log(`CSV written: ${outPath}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});

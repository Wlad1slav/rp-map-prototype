import { ForbiddenException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Army } from '../armies/entities/army.entity';
import { TroopType } from '../armies/entities/troop-type.entity';
import { Building } from '../buildings/entities/building.entity';
import { Province } from '../provinces/entities/province.entity';
import { User } from '../users/entities/user.entity';
import { computeBuildingCap } from '../techs/research-effects';

@Injectable()
export class ObserverService {
  constructor(
    @InjectRepository(Province)
    private readonly provinceRepository: Repository<Province>,
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Army)
    private readonly armyRepository: Repository<Army>,
    @InjectRepository(TroopType)
    private readonly troopTypeRepository: Repository<TroopType>,
    @InjectRepository(Building)
    private readonly buildingRepository: Repository<Building>,
  ) {}

  private ensureLocalOnly(): void {
    if (process.env.NODE_ENV === 'production') {
      throw new ForbiddenException('Observer snapshot is disabled in production');
    }
  }

  private formatBuilding(building: Building) {
    return {
      id: building.id,
      type: building.type,
      name: building.name,
      description: building.description,
      income: building.income,
      upkeep: building.upkeep,
      modifier: building.modifier,
      cost: building.cost ?? 0,
      upgradeTo: building.upgrade_to,
      requirementTech: building.requirement_tech ?? [],
      requirementBuilding: building.requirement_building,
      buildable: building.buildable,
      destructible: building.destructible,
      uniquePerProvince: building.unique_per_province,
      allowedProvinceResources: building.allowed_province_resources,
      requirementResource: building.requirement_resource,
      requirementResourceAmount: building.requirement_resource_amount,
      visible: building.visible,
      canRecruit: building.can_recruit,
    };
  }

  async getSnapshot() {
    this.ensureLocalOnly();

    const [provinces, users, armies, troopTypes, buildings] = await Promise.all([
      this.provinceRepository.find({
        relations: ['provinceBuildings', 'provinceBuildings.building'],
      }),
      this.userRepository.find(),
      this.armyRepository.find({ relations: ['units', 'units.troopType'] }),
      this.troopTypeRepository.find(),
      this.buildingRepository.find(),
    ]);

    const userById = new Map(users.map((user) => [user.id, user]));
    const buildingDtosById = new Map(buildings.map((building) => [building.id, this.formatBuilding(building)]));

    return {
      observedAt: new Date().toISOString(),
      users: users.map((user) => ({
        id: user.id,
        login: user.login,
        countryName: user.country_name,
        color: user.color,
        class: user.class,
      })),
      layout: provinces.map((province) => ({
        id: province.id,
        polygon: province.polygon,
        type: province.type,
        landscape: province.landscape,
        resourceType: province.resource_type,
        regionId: province.region_id,
        neighbors: province.neighbor_ids,
      })),
      state: provinces.map((province) => {
        const owner = province.user_id ? userById.get(province.user_id) : null;
        const completedResearch = owner?.completed_research ?? [];
        return {
          id: province.id,
          userId: province.user_id ?? null,
          localTroops: province.local_troops ?? 0,
          enemyHere: false,
          buildings: (province.provinceBuildings ?? [])
            .filter((provinceBuilding) => provinceBuilding.building)
            .map((provinceBuilding) => ({
              ...this.formatBuilding(provinceBuilding.building),
              instanceId: provinceBuilding.id,
            })),
          buildingCap: computeBuildingCap(province.landscape, completedResearch),
        };
      }),
      armies: armies.map((army) => {
        const totalTroops = (army.units ?? []).reduce((sum, unit) => sum + unit.count, 0);
        return {
          id: army.id,
          name: army.name,
          user_id: army.user_id,
          province_id: army.province_id,
          flat_upkeep: army.flat_upkeep,
          totalTroops,
          units: (army.units ?? []).map((unit) => ({
            id: unit.id,
            army_id: unit.army_id,
            troop_type_id: unit.troop_type_id,
            count: unit.count,
            troopType: unit.troopType,
          })),
        };
      }),
      troopTypes,
      buildings: [...buildingDtosById.values()],
    };
  }
}

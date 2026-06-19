import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Army } from '../armies/entities/army.entity';
import { TroopType } from '../armies/entities/troop-type.entity';
import { Building } from '../buildings/entities/building.entity';
import { Province } from '../provinces/entities/province.entity';
import { User } from '../users/entities/user.entity';
import { ObserverController } from './observer.controller';
import { ObserverService } from './observer.service';

@Module({
  imports: [TypeOrmModule.forFeature([Province, User, Army, TroopType, Building])],
  controllers: [ObserverController],
  providers: [ObserverService],
})
export class ObserverModule {}
